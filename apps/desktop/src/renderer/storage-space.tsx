import { desktopBridge, installedWindows, windowsRequest } from './desktop-bridge.js';
import { OverlayPresence } from './overlay-presence.js';
import type { ConversationStorageProgress } from '@hh/contracts';
import { t } from './locale.js';
import { LoadingLabel } from './loading.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { desktopIdentity } from './account-client.js';
import { client } from './chat-client.js';
import { Drawer } from './components.js';
import './storage-space.css';

const categories = [
  ['data', t('settings.storageSpace.businessData')],
  ['runtime', t('settings.storageSpace.runtimeComponents')],
  ['history', t('settings.storageSpace.sessionsAndRuns')],
  ['cache', t('settings.storageSpace.cacheAndUpdates')],
  ['logs', t('settings.storageSpace.logsAndDiagnostics')],
  ['other', t('settings.storageSpace.workspaceAndOtherFiles')],
] as const;

const cleanups = {
  logs: {
    label: t('settings.storageSpace.logs'),
    detail: t('settings.storageSpace.keepsTheCurrentAndPrevious'),
  },
  packages: {
    label: t('settings.storageSpace.updatePackages'),
    detail: t('settings.storageSpace.removeInstallersThatAreNo'),
  },
} as const;

type CleanupKind = keyof typeof cleanups;
type Snapshot = {
  id: string;
  usage: Record<(typeof categories)[number][0], number>;
  cleanable: Record<CleanupKind, number>;
};
type CleanupResult = { removed: number; skipped: number; failed: number };

function size(bytes: number) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GiB';
  if (bytes >= 1024 ** 2) return Math.round(bytes / 1024 ** 2) + ' MiB';
  if (bytes >= 1024) return Math.round(bytes / 1024) + ' KiB';
  return bytes + ' B';
}

async function request<T>(
  method: 'storageSpace' | 'cleanStorageSpace',
  payload?: { kind: CleanupKind; id: string },
) {
  const input = { method, identity: desktopIdentity(), ...payload };
  const bridge = desktopBridge();
  if (installedWindows()) {
    const response = await windowsRequest(method, JSON.stringify(input));
    if (response === null) throw new Error('invalid_response');
    return JSON.parse(response) as T;
  }
  if (!bridge) throw new Error('unavailable');
  return (await bridge.postMessage(input)) as T;
}

export function useStorageSpace(active: boolean) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [busy, setBusy] = useState<'refresh' | CleanupKind>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [previewValid, setPreviewValid] = useState(false);
  const running = useRef(false);

  const update = useCallback(async (cleanup?: { kind: CleanupKind; id: string }) => {
    if (running.current) return;
    running.current = true;
    setBusy(cleanup?.kind ?? 'refresh');
    setError('');
    setNotice('');
    setPreviewValid(false);
    try {
      if (cleanup) {
        try {
          const result = await request<CleanupResult>('cleanStorageSpace', cleanup);
          if (result.removed)
            setNotice(t('settings.storageSpace.removedFiles', { removed: result.removed }));
          if (result.skipped || result.failed)
            setError(t('settings.storageSpace.someFilesCouldNotBe'));
        } catch {
          setError(t('settings.storageSpace.theCleanupResultIsUnconfirmed'));
        }
      }
      try {
        setSnapshot(await request<Snapshot>('storageSpace'));
        setPreviewValid(true);
      } catch {
        setError((previous) =>
          [previous, t('settings.storageSpace.couldNotReadStorageUsage')].filter(Boolean).join(''),
        );
      }
    } finally {
      running.current = false;
      setBusy(undefined);
    }
  }, []);

  useEffect(() => {
    if (active && !snapshot) void update();
  }, [active, snapshot, update]);

  return {
    refresh: () => void update(),
    clean: (kind: CleanupKind) => {
      if (snapshot && previewValid) void update({ kind, id: snapshot.id });
    },
    snapshot,
    busy,
    error,
    notice,
    previewValid,
  };
}

type StorageVersion = Awaited<ReturnType<typeof client.getStorageVersion>>['version'];

function StorageVersionSetting() {
  const [version, setVersion] = useState<StorageVersion>();
  const [target, setTarget] = useState<StorageVersion>();
  const [switching, setSwitching] = useState(false);
  const [progress, setProgress] = useState<ConversationStorageProgress>();
  const [error, setError] = useState('');

  const readVersion = useCallback(async (requested?: StorageVersion) => {
    setError('');
    try {
      const current = await client.getStorageVersion();
      setVersion(current.version);
      if (requested && current.version !== requested)
        setError(t('settings.storageSpace.switchFailed'));
    } catch {
      setVersion(undefined);
      setError(t('settings.storageSpace.versionUnavailable'));
    }
  }, []);
  useEffect(() => {
    void readVersion();
  }, [readVersion]);

  useEffect(() => {
    const receive = (event: Event) => {
      const { identity, progress } = (
        event as CustomEvent<{ identity: string; progress: ConversationStorageProgress }>
      ).detail;
      if (identity === desktopIdentity()) setProgress(progress);
    };
    window.addEventListener('hh-storage-version-progress', receive);
    return () => window.removeEventListener('hh-storage-version-progress', receive);
  }, []);

  async function switchVersion(next: StorageVersion) {
    setTarget(undefined);
    setProgress(undefined);
    setSwitching(true);
    setError('');
    try {
      setVersion((await client.setStorageVersion(next)).version);
    } catch {
      // A lost reply can follow a committed migration. Read its result before enabling the switch.
      await readVersion(next);
    } finally {
      setSwitching(false);
    }
  }
  return (
    <>
      <div className="storage-version-row">
        <strong>{t('settings.storageSpace.version')}</strong>
        {version ? (
          <>
            <span>
              {t(version === 'new' ? 'settings.storageSpace.new' : 'settings.storageSpace.old')}
            </span>
            <button
              type="button"
              className="memory-switch"
              role="switch"
              aria-label={t('settings.storageSpace.version')}
              aria-checked={version === 'new'}
              disabled={switching}
              onClick={() => setTarget(version === 'new' ? 'old' : 'new')}
            />
          </>
        ) : error ? (
          <button type="button" className="pill" onClick={() => void readVersion()}>
            {t('settings.storageSpace.retry')}
          </button>
        ) : (
          <LoadingLabel>{t('settings.storageSpace.readingVersion')}</LoadingLabel>
        )}
      </div>
      {switching && (
        <label className="storage-version-progress">
          <span role="status">
            {progress?.phase === 'indexes'
              ? t(
                  progress.kind === 'events'
                    ? 'settings.storageSpace.eventIndexProgress'
                    : 'settings.storageSpace.indexProgress',
                  {
                    completed: progress.completed,
                    total: progress.total,
                  },
                )
              : t(
                  progress?.phase === 'history'
                    ? 'settings.storageSpace.historyProgress'
                    : 'settings.storageSpace.switching',
                )}
          </span>
          <progress
            max={progress?.phase === 'indexes' ? progress.total : undefined}
            value={progress?.phase === 'indexes' ? progress.completed : undefined}
          />
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      <OverlayPresence>
        {target && (
          <Drawer
            className="storage-confirm"
            title={t('settings.storageSpace.switchVersion')}
            onClose={() => setTarget(undefined)}
          >
            <div className="storage-space">
              <p>
                {t(
                  target === 'new'
                    ? 'settings.storageSpace.confirmNew'
                    : 'settings.storageSpace.confirmOld',
                )}
              </p>
              <div className="storage-confirm-actions">
                <button type="button" className="pill" onClick={() => setTarget(undefined)}>
                  {t('settings.storageSpace.cancel')}
                </button>
                <button
                  type="button"
                  className="pill primary"
                  onClick={() => void switchVersion(target)}
                >
                  {t('settings.storageSpace.confirmSwitch')}
                </button>
              </div>
            </div>
          </Drawer>
        )}
      </OverlayPresence>
    </>
  );
}

export function StorageSpacePanel({ storage }: { storage: ReturnType<typeof useStorageSpace> }) {
  const [confirm, setConfirm] = useState<CleanupKind>();
  const { snapshot, busy } = storage;
  const rows = snapshot
    ? categories.map(([key, label]) => ({ key, label, bytes: snapshot.usage[key] }))
    : [];
  const total = rows.reduce((sum, row) => sum + row.bytes, 0);
  let offset = 0;
  const slices = rows
    .filter(({ bytes }) => bytes > 0)
    .map(({ key, bytes }) => {
      const start = offset;
      offset += (bytes / total) * 100;
      return `var(--storage-${key}) ${start}% ${offset}%`;
    });
  const cleanupScale = Math.max(
    1,
    snapshot?.cleanable.logs ?? 0,
    snapshot?.cleanable.packages ?? 0,
  );
  return (
    <>
      <div className="storage-space">
        <StorageVersionSetting />
        {!snapshot && busy && (
          <p className="storage-loading" role="status">
            <LoadingLabel>{t('settings.storageSpace.calculatingStorageUsage')}</LoadingLabel>
          </p>
        )}
        {snapshot && (
          <>
            <div className="storage-usage">
              <div
                className="storage-ring"
                style={
                  slices.length ? { background: `conic-gradient(${slices.join(',')})` } : undefined
                }
              >
                <strong>{size(total)}</strong>
              </div>
              <ul className="storage-legend">
                {rows.map(({ key, label, bytes }) => (
                  <li key={key}>
                    <i style={{ background: `var(--storage-${key})` }} aria-hidden="true" />
                    <span>{label}</span>
                    <span>{size(bytes)}</span>
                    <small>{total ? Math.round((bytes / total) * 100) : 0}%</small>
                  </li>
                ))}
              </ul>
            </div>
            <section className="storage-cleanup" aria-labelledby="storage-cleanup-title">
              <h3 id="storage-cleanup-title">{t('settings.storageSpace.cleanUp')}</h3>
              {(installedWindows()
                ? (['logs'] as const)
                : (Object.keys(cleanups) as CleanupKind[])
              ).map((kind) => (
                <div className="storage-cleanup-row" key={kind}>
                  <div>
                    <strong>{cleanups[kind].label}</strong>
                    <p>{cleanups[kind].detail}</p>
                  </div>
                  <div className="storage-cleanup-size">
                    <span>
                      {snapshot.cleanable[kind]
                        ? size(snapshot.cleanable[kind])
                        : t('settings.storageSpace.noFilesToRemove')}
                    </span>
                    <div className="storage-cleanup-track" aria-hidden="true">
                      <i style={{ width: `${(snapshot.cleanable[kind] / cleanupScale) * 100}%` }} />
                    </div>
                  </div>
                  <button
                    type="button"
                    className="pill"
                    aria-label={t('settings.storageSpace.cleanUp2', {
                      label: cleanups[kind].label,
                    })}
                    disabled={Boolean(busy) || !storage.previewValid || !snapshot.cleanable[kind]}
                    onClick={() => setConfirm(kind)}
                  >
                    {busy === kind ? (
                      <LoadingLabel>{t('settings.storageSpace.cleaningUp')}</LoadingLabel>
                    ) : (
                      t('settings.storageSpace.cleanUp')
                    )}
                  </button>
                </div>
              ))}
            </section>
          </>
        )}
        {storage.notice && <p role="status">{storage.notice}</p>}
        {storage.error && <p role="alert">{storage.error}</p>}
      </div>
      <OverlayPresence>
        {confirm && snapshot && (
          <Drawer
            title={t('settings.storageSpace.cleanUp3', { label: cleanups[confirm].label })}
            className="storage-confirm"
            onClose={() => setConfirm(undefined)}
          >
            <div className="storage-space">
              <p>
                {t('settings.storageSpace.cleanupSize', {
                  size: size(snapshot.cleanable[confirm]),
                })}
              </p>
              <div className="storage-confirm-actions">
                <button type="button" className="pill" onClick={() => setConfirm(undefined)}>
                  {t('settings.storageSpace.cancel')}
                </button>
                <button
                  type="button"
                  className="pill"
                  onClick={() => {
                    setConfirm(undefined);
                    storage.clean(confirm);
                  }}
                >
                  {t('settings.storageSpace.confirmCleanup')}
                </button>
              </div>
            </div>
          </Drawer>
        )}
      </OverlayPresence>
    </>
  );
}
