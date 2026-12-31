import type { DesktopEmbeddingStatus } from '@hi-harness/contracts';

export function watchEmbeddingProgress(options: {
  settings: () => Promise<DesktopEmbeddingStatus | null>;
  rebuilding: () => Promise<boolean>;
  onSettings: (value: DesktopEmbeddingStatus | null) => void;
  onError: (error: unknown) => void;
  onRebuilding: (value: boolean) => void;
}) {
  let stopped = false;
  let saving = false;
  const visible = () => !stopped && !saving && document.visibilityState === 'visible';

  // Each endpoint owns at most one read. A download tick must not restart a slow index read.
  function poll<T>(
    nextDelay: (failures: number) => number | undefined,
    read: () => Promise<T>,
    apply: (value: T) => void,
    active: () => boolean,
    onError?: (error: unknown) => void,
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let queued = false;
    async function refresh(failures = 0) {
      clearTimeout(timer);
      if (!visible()) return;
      if (reading) {
        queued = true;
        return;
      }
      reading = true;
      queued = false;
      const result = await read().then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      reading = false;
      if (!visible()) return;
      if (queued) {
        void refresh();
        return;
      }
      const failed = 'error' in result;
      if (failed) onError?.(result.error);
      else apply(result.value);
      if (!active()) return;
      const consecutive = failed ? failures + 1 : 0;
      const delay = nextDelay(consecutive);
      if (delay !== undefined) timer = setTimeout(() => void refresh(consecutive), delay);
    }
    return refresh;
  }

  let downloading = false;
  let rebuilding = false;
  // The first status may predate model activation. Check once after both opening
  // reads settle, regardless of their order, without interrupting a slow check.
  const opening = new Set(['settings', 'index']);
  function opened(source: 'settings' | 'index') {
    if (opening.delete(source) && !opening.size && !rebuilding) void index();
  }

  // A rebuild has no manual retry button. Keep checking while visible,
  // but back off during an outage and reset the delay on success.
  const rebuildDelays = [2000, 2000, 4000, 8000, 16000];
  const index = poll(
    (failures) => rebuildDelays[failures] ?? 30000,
    options.rebuilding,
    (value) => {
      rebuilding = value;
      options.onRebuilding(value);
      opened('index');
    },
    () => rebuilding,
    () => opened('index'),
  );
  const download = poll(
    (failures) => (failures > 1 ? undefined : 1000),
    options.settings,
    (value) => {
      options.onSettings(value);
      const active = value?.download?.state === 'downloading';
      if (downloading && !active) void index();
      downloading = active;
      if (value) opened('settings');
    },
    () => downloading,
    options.onError,
  );

  function refresh() {
    void download();
    void index();
  }
  document.addEventListener('visibilitychange', refresh);
  refresh();
  return {
    refresh,
    beginWrite() {
      saving = true;
      refresh();
    },
    endWrite(updated?: DesktopEmbeddingStatus) {
      saving = false;
      if (updated) downloading = updated.download?.state === 'downloading';
      refresh();
    },
    stop() {
      stopped = true;
      document.removeEventListener('visibilitychange', refresh);
      refresh();
    },
  };
}
