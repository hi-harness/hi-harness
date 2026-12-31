import type { ChannelSettings } from '@hi-harness/contracts';

export function watchChannelSettings(
  read: () => Promise<ChannelSettings>,
  update: (settings: ChannelSettings | undefined) => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let reading = false;
  let refreshPending = false;
  const visible = () => !stopped && document.visibilityState === 'visible';

  async function refresh() {
    if (!visible()) return;
    if (reading) {
      // A return to the page during a read needs one fresh result, not a second concurrent read.
      refreshPending = true;
      return;
    }
    reading = true;
    refreshPending = false;
    let settings: ChannelSettings | undefined;
    try {
      settings = await read();
    } catch {
      settings = undefined;
    }
    reading = false;
    if (!visible()) return;
    if (refreshPending) {
      void refresh();
      return;
    }
    update(settings);
    timer = setTimeout(refresh, 5000);
  }

  function visibilityChanged() {
    clearTimeout(timer);
    void refresh();
  }

  document.addEventListener('visibilitychange', visibilityChanged);
  void refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', visibilityChanged);
  };
}
