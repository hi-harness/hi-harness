import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type {
  StorageInstancesCommand,
  StorageInstancesResult,
  StorageInstancesSnapshot,
} from '@hh/contracts';
import { desktopIdentity } from '../../../host/account-client.js';
import {
  desktopBridge,
  installedWindows,
  windowsHost,
  windowsRequest,
} from '../../../host/desktop-bridge.js';
import { t } from '../../../i18n/locale.js';
import { FeedbackToast } from '../../../ui/result-toast.js';
import { LoadingLabel } from '../../../ui/loading.js';
import { UiSelect } from '../../../ui/ui-select.js';
import { SettingsFormDialog } from '../settings-form-dialog.js';
import {
  storageConfig,
  storageFields,
  storageFormatId,
  type StorageField,
} from './storage-schema.js';

async function requestStorage(command: StorageInstancesCommand, identity: string) {
  const input = { method: 'storageInstances', identity, command };
  if (installedWindows()) {
    const result = await windowsRequest('storageInstances', JSON.stringify(input));
    if (result === null) throw new Error('invalid_response');
    return JSON.parse(result) as StorageInstancesResult;
  }
  const bridge = desktopBridge();
  if (!bridge) throw new Error('storage_not_managed');
  return (await bridge.postMessage(input)) as StorageInstancesResult;
}

function subscribeIdentity(update: () => void) {
  window.addEventListener('hh-identity-changed', update);
  return () => window.removeEventListener('hh-identity-changed', update);
}

const stateLabels = {
  ready: 'settings.storageInstances.ready',
  pending: 'settings.storageInstances.pending',
  failed: 'settings.storageInstances.failed',
  retired: 'settings.storageInstances.retired',
  migrating: 'settings.storageInstances.migrating',
  catching_up: 'settings.storageInstances.catchingUp',
  caught_up: 'settings.storageInstances.caughtUp',
} as const;

type Intent = { operationId: string; expectedRevision: number } & (
  | { action: 'create' }
  | { action: 'migrate' | 'requestPrimary' | 'retire' | 'cleanup'; targetId: string }
);
type ReadState = 'loading' | 'ready' | 'notManaged' | 'failed';

const instanceActions = {
  migrate: {
    label: 'settings.storageInstances.migrate',
    title: 'settings.storageInstances.migrateTitle',
    confirmation: 'settings.storageInstances.confirmMigration',
  },
  requestPrimary: {
    label: 'settings.storageInstances.switch',
    title: 'settings.storageInstances.switchTitle',
    confirmation: 'settings.storageInstances.confirmSwitch',
  },
  retire: {
    label: 'settings.storageInstances.retire',
    title: 'settings.storageInstances.retire',
    confirmation: 'settings.storageInstances.confirmRetirement',
  },
  cleanup: {
    label: 'settings.storageInstances.cleanup',
    title: 'settings.storageInstances.cleanup',
    confirmation: 'settings.storageInstances.confirmCleanup',
  },
} as const;

function newestSnapshot(
  current: StorageInstancesSnapshot | undefined,
  update: StorageInstancesSnapshot,
) {
  return current && current.configRevision > update.configRevision ? current : update;
}

export function StorageInstancesPanel({ refreshRevision }: { refreshRevision: number }) {
  const identity = useSyncExternalStore(subscribeIdentity, desktopIdentity, desktopIdentity);
  if (!identity) return null;
  return (
    <StorageInstancesForSession
      key={identity}
      identity={identity}
      refreshRevision={refreshRevision}
    />
  );
}

function StorageInstancesForSession({
  identity,
  refreshRevision,
}: {
  identity: string;
  refreshRevision: number;
}) {
  const [snapshot, setSnapshot] = useState<StorageInstancesSnapshot>();
  const [readState, setReadState] = useState<ReadState>('loading');
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [intent, setIntent] = useState<Intent>();
  const [formatId, setFormatId] = useState('');
  const lastRequest = useRef(0);
  const read = useCallback(
    async (quiet = false) => {
      const sequence = ++lastRequest.current;
      try {
        const result = await requestStorage({ action: 'list' }, identity);
        if (sequence !== lastRequest.current || identity !== desktopIdentity()) return;
        setSnapshot((current) => newestSnapshot(current, result.snapshot));
        setReadState('ready');
      } catch (error) {
        if (quiet || sequence !== lastRequest.current || identity !== desktopIdentity()) return;
        setReadState(
          error instanceof Error && error.message === 'storage_not_managed'
            ? 'notManaged'
            : 'failed',
        );
      }
    },
    [identity],
  );

  useEffect(() => {
    void read();
    const ready = (event: Event) => {
      if ((event as MessageEvent).data?.storagePrimaryReady) void read(true);
    };
    const host = windowsHost();
    host?.addEventListener('message', ready);
    return () => {
      lastRequest.current++;
      host?.removeEventListener('message', ready);
    };
  }, [read, refreshRevision]);

  const trackProgress =
    snapshot?.publication?.state === 'pending' ||
    snapshot?.instances.some((instance) => instance.state === 'pending' || instance.progress);
  useEffect(() => {
    if (!trackProgress || busy || intent) return;
    let cancelled = false;
    async function poll() {
      await read(true);
      if (!cancelled) timer = window.setTimeout(poll, 2000);
    }
    let timer = window.setTimeout(poll, 2000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [trackProgress, busy, intent, read]);

  if (readState === 'notManaged' && !snapshot) return null;
  const formats = (snapshot?.formats ?? []).filter((format) => storageFields(format.configSchema));
  const selected = formats.find((format) => storageFormatId(format) === formatId);
  const fields = selected && storageFields(selected.configSchema);

  function open(action: Intent['action'], targetId?: string) {
    if (!snapshot) return;
    setFailure(undefined);
    const retry =
      action === 'cleanup'
        ? snapshot.instances.find((instance) => instance.id === targetId)?.cleanupOperation
        : undefined;
    const expected = retry ?? {
      operationId: crypto.randomUUID(),
      expectedRevision: snapshot.configRevision,
    };
    if (action === 'create') {
      const first = formats[0];
      if (!first) return;
      setFormatId(storageFormatId(first));
      setIntent({ action, ...expected });
    } else if (targetId) {
      setIntent({ action, targetId, ...expected });
    }
  }

  async function submit(form: HTMLFormElement) {
    if (!intent || busy) return;
    let command: StorageInstancesCommand;
    if (intent.action === 'create') {
      if (!selected || !fields) return;
      const { type, format, formatVersion } = selected;
      try {
        command = {
          ...intent,
          format: { type, format, formatVersion },
          config: storageConfig(fields, new FormData(form)),
        };
      } catch {
        setFailure(t('settings.storageInstances.invalidConfiguration'));
        return;
      }
    } else command = intent;
    setBusy(true);
    setFailure(undefined);
    lastRequest.current++;
    try {
      const result = await requestStorage(command, identity);
      if (identity !== desktopIdentity()) return;
      setSnapshot((current) => newestSnapshot(current, result.snapshot));
      setReadState('ready');
      setIntent(undefined);
    } catch (error) {
      if (identity !== desktopIdentity()) return;
      if (error instanceof Error && error.message === 'conflict') {
        setIntent(undefined);
        setFailure(t('settings.storageInstances.conflict'));
        void read(true);
      } else if (error instanceof Error && error.message === 'invalid_request') {
        setFailure(t('settings.storageInstances.invalidConfiguration'));
      } else {
        setFailure(t('settings.storageInstances.actionFailed'));
        void read(true);
      }
    } finally {
      setBusy(false);
    }
  }

  const title =
    intent && intent.action !== 'create'
      ? t(instanceActions[intent.action].title)
      : t('settings.storageInstances.create');
  return (
    <section
      className="storage-instance-section grouped-settings"
      aria-labelledby="storage-instances-heading"
    >
      <div className="settings-group">
        <div className="storage-cleanup-heading">
          <h3 id="storage-instances-heading">{t('settings.storageInstances.heading')}</h3>
          {snapshot && formats.length > 0 && (
            <button
              className="storage-cleanup-action"
              type="button"
              aria-haspopup="dialog"
              disabled={
                busy || readState !== 'ready' || Boolean(snapshot.publication?.state === 'pending')
              }
              onClick={() => open('create')}
            >
              {t('settings.storageInstances.create')}
            </button>
          )}
        </div>
        {readState === 'loading' && (
          <p role="status">
            <LoadingLabel>{t('settings.storageInstances.loading')}</LoadingLabel>
          </p>
        )}
        {readState === 'failed' && (
          <FeedbackToast tone="danger">{t('settings.storageInstances.loadFailed')}</FeedbackToast>
        )}
        {snapshot?.instances.map((instance) => (
          <div className="storage-instance-row" key={instance.id}>
            <div className="storage-instance-summary">
              <strong>{instance.id}</strong>
              <p>
                {instance.format} v{instance.formatVersion} ·{' '}
                {t(stateLabels[instance.progress ?? instance.state])}
              </p>
            </div>
            {snapshot.primaryStorageId === instance.id && (
              <span>{t('settings.storageInstances.primary')}</span>
            )}
            {(['migrate', 'requestPrimary', 'retire', 'cleanup'] as const)
              .filter((action) => instance.actions.includes(action))
              .map((action) => (
                <button
                  key={action}
                  className="storage-cleanup-action"
                  type="button"
                  aria-haspopup="dialog"
                  disabled={
                    busy || readState !== 'ready' || snapshot.publication?.state === 'pending'
                  }
                  onClick={() => open(action, instance.id)}
                >
                  {t(
                    action === 'cleanup' && instance.cleanupOperation
                      ? 'settings.storageInstances.retryCleanup'
                      : instanceActions[action].label,
                  )}
                </button>
              ))}
          </div>
        ))}
        {snapshot?.publication?.state === 'pending' && (
          <p role="status">
            {t('settings.storageInstances.waitingForRestart', {
              instance: snapshot.publication.targetId,
            })}
          </p>
        )}
        {snapshot?.publication?.state === 'rejected' && (
          <FeedbackToast tone="danger">
            {t('settings.storageInstances.switchRejected')}
          </FeedbackToast>
        )}
      </div>
      {!intent && failure && <FeedbackToast tone="danger">{failure}</FeedbackToast>}
      {intent && (
        <SettingsFormDialog
          title={title}
          onClose={() => {
            setIntent(undefined);
            setFailure(undefined);
          }}
          onSubmit={submit}
          busy={busy}
          submitDisabled={intent.action === 'create' && !fields}
          submitLabel={
            intent.action === 'requestPrimary'
              ? t('settings.storageInstances.restartAndSwitch')
              : title
          }
        >
          {intent.action === 'create' ? (
            <>
              <UiSelect
                label={t('settings.storageInstances.format')}
                value={formatId}
                onChange={setFormatId}
                disabled={busy}
                options={formats.map((format) => ({
                  value: storageFormatId(format),
                  label: `${format.format} v${format.formatVersion} · ${t(format.type === 'standard' ? 'settings.storageInstances.standard' : 'settings.storageInstances.auxiliary')}`,
                  detail: format.formatComment,
                }))}
              />
              <fieldset disabled={busy} className="storage-instance-form" key={formatId}>
                {fields?.map((field) => (
                  <StorageConfigField key={field.key} field={field} />
                ))}
              </fieldset>
            </>
          ) : (
            <p>{t(instanceActions[intent.action].confirmation, { instance: intent.targetId })}</p>
          )}
          {failure && <FeedbackToast tone="danger">{failure}</FeedbackToast>}
        </SettingsFormDialog>
      )}
    </section>
  );
}

function StorageConfigField({ field }: { field: StorageField }) {
  const choices = field.choices ?? (field.type === 'boolean' ? ['true', 'false'] : undefined);
  return (
    <label className="storage-instance-field">
      <span>{field.label}</span>
      {choices ? (
        <select name={field.key} required={field.required} defaultValue="">
          <option value="">{t('settings.storageInstances.useDefault')}</option>
          {choices.map((choice) => (
            <option value={choice} key={choice}>
              {field.type === 'boolean'
                ? t(
                    choice === 'true'
                      ? 'settings.storageInstances.enabled'
                      : 'settings.storageInstances.disabled',
                  )
                : choice}
            </option>
          ))}
        </select>
      ) : field.type === 'json' ? (
        <textarea name={field.key} required={field.required} rows={3} spellCheck={false} />
      ) : (
        <input
          name={field.key}
          required={field.required}
          autoComplete="off"
          type={field.type === 'integer' ? 'number' : field.type}
          {...(field.type === 'integer' || field.type === 'number'
            ? { step: field.type === 'integer' ? 1 : 'any' }
            : {})}
        />
      )}
    </label>
  );
}
