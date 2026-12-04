import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Checkbox } from '@heroui/react/checkbox';
import { Chip } from '@heroui/react/chip';
import { Label } from '@heroui/react/label';
import {
  defaultStorageRetirementSchedule,
  storageRetirementScheduleSchema,
  type StorageInstanceAction,
  type StorageInstancesCommand,
  type StorageInstancesResult,
  type StorageInstancesSnapshot,
} from '@hh/contracts';
import { desktopIdentity } from '../../../host/account-client.js';
import {
  desktopBridge,
  installedWindows,
  windowsHost,
  windowsRequest,
} from '../../../host/desktop-bridge.js';
import { t } from '../../../i18n/locale.js';
import type { MessageKey } from '../../../i18n/locale-messages.js';
import { IconButton } from '../../../ui/components.js';
import { FeedbackToast } from '../../../ui/result-toast.js';
import { LoadingLabel } from '../../../ui/loading.js';
import { UiSelect } from '../../../ui/ui-select.js';
import { SettingsFormDialog } from '../settings-form-dialog.js';
import { storageSize } from './storage-size.js';
import {
  storageConfig,
  storageFields,
  storageFormatId,
  type StorageField,
} from './storage-schema.js';

async function postStorage(command: StorageInstancesCommand, identity: string): Promise<unknown> {
  const input = { method: 'storageInstances', identity, command };
  if (installedWindows()) {
    const result = await windowsRequest('storageInstances', JSON.stringify(input));
    return result === null ? null : JSON.parse(result);
  }
  const bridge = desktopBridge();
  if (!bridge) throw new Error('storage_not_managed');
  return bridge.postMessage(input);
}

async function requestStorage(command: StorageInstancesCommand, identity: string) {
  const result = await postStorage(command, identity);
  if (!result) throw new Error('invalid_response');
  return result as StorageInstancesResult;
}

function subscribeIdentity(update: () => void) {
  window.addEventListener('hh-identity-changed', update);
  return () => window.removeEventListener('hh-identity-changed', update);
}

const storageStates = {
  ready: { label: 'settings.storageInstances.ready', color: 'success' },
  pending: { label: 'settings.storageInstances.pending', color: 'warning' },
  failed: { label: 'settings.storageInstances.failed', color: 'danger' },
  retired: { label: 'settings.storageInstances.retired', color: 'default' },
  migrating: { label: 'settings.storageInstances.migrating', color: 'accent' },
  catching_up: { label: 'settings.storageInstances.catchingUp', color: 'accent' },
  caught_up: { label: 'settings.storageInstances.caughtUp', color: 'success' },
} as const;

function storageLifecycleLabel(
  lifecycle: NonNullable<StorageInstancesSnapshot['instances'][number]['lifecycle']>,
) {
  if (lifecycle.state === 'cleaned') return t('settings.storageInstances.filesCleaned');
  if (lifecycle.state === 'scheduled') {
    return t(
      lifecycle.writing
        ? 'settings.storageInstances.writingUntilRetirement'
        : 'settings.storageInstances.scheduledRetirement',
      { date: new Date(lifecycle.retireAt).toLocaleString() },
    );
  }
  const key = {
    retained: 'settings.storageInstances.retainedUntil',
    cleanup_pending: 'settings.storageInstances.pendingFileCleanup',
    cleanup_blocked: 'settings.storageInstances.blockedFileCleanup',
  } as const;
  return t(key[lifecycle.state], { date: new Date(lifecycle.cleanupAt).toLocaleString() });
}

const creationStates = {
  pending: { label: 'settings.storageInstances.initializationPending', color: 'warning' },
  running: { label: 'settings.storageInstances.initializing', color: 'accent' },
  failed: { label: 'settings.storageInstances.initializationFailed', color: 'danger' },
} as const;

const creationPhaseLabels = new Map<string, MessageKey>([
  ['preparing', 'settings.storageInstances.preparingInitialization'],
  ['copying', 'settings.storageInstances.copyingData'],
  ['checking', 'settings.storageInstances.checkingTarget'],
  ['verifying', 'settings.storageInstances.verifyingData'],
  ['publishing', 'settings.storageInstances.publishingInstance'],
]);

const creationOptions = [
  { key: 'physicalCopy', label: 'settings.storageInstances.physicalCopy' },
  { key: 'verifyData', label: 'settings.storageInstances.verifyData' },
  { key: 'makePrimary', label: 'settings.storageInstances.makePrimary' },
] as const;

const defaultCreationOptions = { physicalCopy: false, verifyData: false, makePrimary: false };

const retirementFields = [
  { name: 'delayHours', label: 'settings.storageInstances.retirementDelayHours' },
  { name: 'retainHours', label: 'settings.storageInstances.retentionHours' },
] as const;

type Intent = { operationId: string; expectedRevision: number } & (
  | { action: 'create' }
  | { action: StorageInstanceAction; targetId: string }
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
    confirmation: 'settings.storageInstances.confirmScheduledRetirement',
  },
  cleanup: {
    label: 'settings.storageInstances.cleanup',
    title: 'settings.storageInstances.cleanup',
    confirmation: 'settings.storageInstances.confirmCleanup',
  },
  retryCreate: {
    label: 'settings.storageInstances.retryCreate',
    title: 'settings.storageInstances.retryCreate',
    confirmation: 'settings.storageInstances.confirmRetryCreate',
  },
  dismissCleaned: {
    label: 'settings.storageInstances.deleteRecord',
    title: 'settings.storageInstances.deleteRecord',
    confirmation: 'settings.storageInstances.confirmDeleteRecord',
  },
} as const;

const actionOrder = [
  'retryCreate',
  'migrate',
  'requestPrimary',
  'retire',
  'cleanup',
  'dismissCleaned',
] as const;

function newestSnapshot(
  current: StorageInstancesSnapshot | undefined,
  update: StorageInstancesSnapshot,
  includesDetails = false,
) {
  if (current && current.configRevision > update.configRevision) return current;
  if (!current || includesDetails) return update;
  const details = new Map(current.instances.map(({ id, local }) => [id, local]));
  return {
    ...update,
    instances: update.instances.map((instance) => {
      const local = details.get(instance.id);
      return local && instance.lifecycle?.state !== 'cleaned' ? { ...instance, local } : instance;
    }),
  };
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

function storageInstanceName(id: string) {
  return id.replace(/-(\d+)-(\d{3})$/, '-v$1-$2');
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
  const [options, setOptions] = useState(defaultCreationOptions);
  const [switchOnline, setSwitchOnline] = useState(false);
  const [retireImmediately, setRetireImmediately] = useState(false);
  const submitting = useRef(false);
  const lastRequest = useRef(0);
  const read = useCallback(
    async (quiet = false, includeLocalDetails = true) => {
      const sequence = ++lastRequest.current;
      try {
        const result = await requestStorage({ action: 'list', includeLocalDetails }, identity);
        if (sequence !== lastRequest.current || identity !== desktopIdentity()) return;
        setSnapshot((current) => newestSnapshot(current, result.snapshot, includeLocalDetails));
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
    snapshot?.instances.some(
      (instance) =>
        instance.creation?.state === 'running' || instance.state === 'pending' || instance.progress,
    );
  const lifecycleDeadline = Math.min(
    ...(snapshot?.instances.flatMap(({ lifecycle }) =>
      !lifecycle || lifecycle.state === 'cleaned'
        ? []
        : [lifecycle.state === 'scheduled' ? lifecycle.retireAt : lifecycle.cleanupAt],
    ) ?? []),
  );
  useEffect(() => {
    if ((!trackProgress && !Number.isFinite(lifecycleDeadline)) || busy || intent) return;
    const pollingDelay = () => {
      if (trackProgress) return 2_000;
      const remaining = lifecycleDeadline - Date.now();
      return remaining > 0 ? Math.min(60_000, Math.max(2_000, remaining)) : 60_000;
    };
    let cancelled = false;
    async function poll() {
      await read(true, !trackProgress);
      if (!cancelled) timer = window.setTimeout(poll, pollingDelay());
    }
    let timer = window.setTimeout(poll, pollingDelay());
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [trackProgress, lifecycleDeadline, busy, intent, read]);

  if (readState === 'notManaged' && !snapshot) return null;
  const formats = (snapshot?.formats ?? []).filter((format) => storageFields(format.configSchema));
  const selected = formats.find((format) => storageFormatId(format) === formatId);
  const fields = selected && storageFields(selected.configSchema);
  const standard = selected?.type === 'standard';
  const replacesPrimary = selected?.makePrimaryRequired === true;
  const initializationPending = snapshot?.instances.some(
    ({ creation }) => creation?.state === 'pending' || creation?.state === 'running',
  );
  const actionsDisabled =
    busy || readState !== 'ready' || snapshot?.publication?.state === 'pending';
  const onlinePrimaryAvailable =
    intent?.action === 'requestPrimary' &&
    snapshot?.instances.find(({ id }) => id === intent.targetId)?.onlinePrimaryAvailable;

  function open(action: Intent['action'], targetId?: string) {
    if (!snapshot || submitting.current) return;
    setFailure(undefined);
    setSwitchOnline(false);
    setRetireImmediately(false);
    const instance = snapshot.instances.find(({ id }) => id === targetId);
    const retry =
      action === 'cleanup'
        ? instance?.cleanupOperation
        : action === 'retryCreate' && instance?.creation
          ? {
              operationId: instance.creation.operationId,
              expectedRevision: snapshot.configRevision,
            }
          : undefined;
    if (action === 'retryCreate' && !retry) return;
    const expected = retry ?? {
      operationId: crypto.randomUUID(),
      expectedRevision: snapshot.configRevision,
    };
    if (action === 'create') {
      const first = formats[0];
      if (!first) return;
      setFormatId(storageFormatId(first));
      setOptions(defaultCreationOptions);
      setIntent({ action, ...expected });
    } else if (targetId) {
      setIntent({ action, targetId, ...expected });
    }
  }

  function changeFormat(nextFormatId: string) {
    setFormatId(nextFormatId);
    const next = formats.find((format) => storageFormatId(format) === nextFormatId);
    setOptions((current) => ({
      ...current,
      physicalCopy: !!next?.physicalCopyAvailable && current.physicalCopy,
      makePrimary:
        next?.makePrimaryAvailable !== false && !next?.makePrimaryRequired && current.makePrimary,
    }));
  }

  async function submit(form: HTMLFormElement) {
    if (!intent || submitting.current) return;
    let command: StorageInstancesCommand;
    if (intent.action === 'create') {
      if (!selected || !fields || (replacesPrimary && !options.makePrimary)) return;
      const { type, format, formatVersion } = selected;
      try {
        command = {
          ...intent,
          format: { type, format, formatVersion },
          config: storageConfig(fields, new FormData(form)),
          ...(standard
            ? {
                copyMethod:
                  selected.physicalCopyAvailable && options.physicalCopy ? 'physical' : 'logical',
                verifyData: replacesPrimary || options.verifyData,
                makePrimary: selected.makePrimaryAvailable !== false && options.makePrimary,
              }
            : {}),
        };
      } catch {
        setFailure(t('settings.storageInstances.invalidConfiguration'));
        return;
      }
    } else if (intent.action === 'requestPrimary') {
      if (switchOnline && !onlinePrimaryAvailable) {
        setFailure(t('settings.storageInstances.conflict'));
        return;
      }
      command = {
        ...intent,
        action: 'requestPrimary',
        ...(switchOnline && { online: true }),
      };
    } else if (intent.action === 'retire') {
      const data = new FormData(form);
      const schedule = storageRetirementScheduleSchema.safeParse(
        retireImmediately
          ? { delayHours: 0, retainHours: 0 }
          : {
              delayHours: Number(data.get('delayHours') || NaN),
              retainHours: Number(data.get('retainHours') || NaN),
            },
      );
      if (!schedule.success) {
        setFailure(t('settings.storageInstances.invalidConfiguration'));
        return;
      }
      command = { ...intent, action: 'retire', schedule: schedule.data };
    } else command = { ...intent, action: intent.action };
    await sendCommand(command);
  }

  async function sendCommand(command: StorageInstancesCommand) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFailure(undefined);
    lastRequest.current++;
    try {
      const result = await requestStorage(command, identity);
      if (identity !== desktopIdentity()) return;
      setSnapshot((current) => newestSnapshot(current, result.snapshot));
      setReadState('ready');
      setIntent(undefined);
      if (!result.restartRequired) void read(true);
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
      submitting.current = false;
      setBusy(false);
    }
  }

  async function openDirectory(instanceId: string) {
    setFailure(undefined);
    try {
      await postStorage({ action: 'localDirectory', instanceId }, identity);
    } catch {
      if (identity === desktopIdentity())
        setFailure(t('settings.storageInstances.openFolderFailed'));
    }
  }

  const continuing =
    intent?.action === 'retryCreate' &&
    snapshot?.instances.find(({ id }) => id === intent.targetId)?.creation?.state === 'pending';
  const title = continuing
    ? t('settings.storageInstances.continueCreate')
    : intent && intent.action !== 'create'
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
              disabled={Boolean(actionsDisabled || initializationPending)}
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
        {snapshot?.instances.map((instance) => {
          const { creation } = instance;
          const { label, color } = creation
            ? creationStates[creation.state]
            : storageStates[instance.progress ?? instance.state];
          const phaseLabel = creation?.phase && creationPhaseLabels.get(creation.phase);
          const errorCode = creation?.error;
          const lifecycle = instance.lifecycle;
          const usage = instance.local?.usage;
          const folderAvailable = Boolean(instance.local && lifecycle?.state !== 'cleaned');
          return (
            <div className="storage-instance-row" key={instance.id}>
              <div className="storage-instance-summary">
                <strong>{storageInstanceName(instance.id)}</strong>
                <p className="storage-instance-format">
                  <span>
                    {instance.format} v{instance.formatVersion}
                  </span>
                  <Chip size="sm" variant="soft" color={color}>
                    <Chip.Label>{t(label)}</Chip.Label>
                  </Chip>
                </p>
                {usage ? (
                  <p>
                    {t('settings.storageInstances.usage', {
                      databases: usage.databases,
                      tables: usage.tables,
                      size: storageSize(usage.bytes),
                    })}
                  </p>
                ) : (
                  <p>{t('settings.storageInstances.usageUnavailable')}</p>
                )}
                {lifecycle && <p>{storageLifecycleLabel(lifecycle)}</p>}
                {lifecycle?.state === 'scheduled' && lifecycle.cleanupAt !== undefined && (
                  <p>
                    {t('settings.storageInstances.estimatedFileCleanup', {
                      date: new Date(lifecycle.cleanupAt).toLocaleString(),
                    })}
                  </p>
                )}
                {phaseLabel && <p>{t(phaseLabel)}</p>}
                {creation?.state === 'failed' && (
                  <p>
                    {errorCode && /^[a-z][a-z0-9_]{1,95}$/.test(errorCode)
                      ? t('settings.storageInstances.initializationError', { error: errorCode })
                      : t('settings.storageInstances.initializationErrorGeneric')}
                  </p>
                )}
              </div>
              {snapshot.primaryStorageId === instance.id && (
                <span>{t('settings.storageInstances.primary')}</span>
              )}
              {actionOrder
                .filter((action) => instance.actions.includes(action))
                .map((action) => {
                  const label =
                    action === 'cleanup' && instance.cleanupOperation
                      ? 'settings.storageInstances.retryCleanup'
                      : action === 'retryCreate' && creation?.state === 'pending'
                        ? 'settings.storageInstances.continueCreate'
                        : instanceActions[action].label;
                  return (
                    <button
                      key={action}
                      className="storage-cleanup-action"
                      type="button"
                      aria-haspopup="dialog"
                      disabled={Boolean(
                        actionsDisabled ||
                          (action === 'retryCreate'
                            ? !creation || creation.state === 'running'
                            : initializationPending),
                      )}
                      onClick={() => open(action, instance.id)}
                    >
                      {t(label)}
                    </button>
                  );
                })}
              <IconButton
                icon="folder"
                label={t('settings.storageInstances.openFolder', {
                  instance: storageInstanceName(instance.id),
                })}
                title={
                  folderAvailable ? undefined : t('settings.storageInstances.folderUnavailable')
                }
                disabled={!folderAvailable}
                onClick={() => void openDirectory(instance.id)}
              />
            </div>
          );
        })}
        {snapshot?.publication?.state === 'pending' && (
          <p role="status">
            {t('settings.storageInstances.waitingForRestart', {
              instance: storageInstanceName(snapshot.publication.targetId),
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
          submitDisabled={
            intent.action === 'create' && (!fields || (replacesPrimary && !options.makePrimary))
          }
          submitLabel={
            (intent.action === 'create' && standard) || intent.action === 'retryCreate'
              ? t('settings.storageInstances.restartAndInitialize')
              : intent.action === 'requestPrimary'
                ? t(
                    switchOnline
                      ? 'settings.storageInstances.switchNow'
                      : 'settings.storageInstances.restartAndSwitch',
                  )
                : intent.action === 'retire' && retireImmediately
                  ? t('settings.storageInstances.retireAndCleanup')
                  : title
          }
        >
          {intent.action === 'create' ? (
            <>
              <UiSelect
                label={t('settings.storageInstances.format')}
                value={formatId}
                onChange={changeFormat}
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
              {standard && (
                <fieldset disabled={busy} className="storage-instance-form">
                  <p>
                    {t(
                      replacesPrimary
                        ? 'settings.storageInstances.replacePrimaryDescription'
                        : 'settings.storageInstances.initializeDescription',
                    )}
                  </p>
                  {creationOptions
                    .filter(
                      ({ key }) =>
                        (key !== 'physicalCopy' || selected.physicalCopyAvailable) &&
                        (key !== 'verifyData' || !replacesPrimary) &&
                        (key !== 'makePrimary' || selected.makePrimaryAvailable !== false),
                    )
                    .map(({ key, label }) => (
                      <Checkbox
                        key={key}
                        isSelected={options[key]}
                        isDisabled={busy}
                        onChange={(checked) =>
                          setOptions((current) => ({ ...current, [key]: checked }))
                        }
                      >
                        <Checkbox.Content>
                          <Checkbox.Control>
                            <Checkbox.Indicator />
                          </Checkbox.Control>
                          <Label>{t(label)}</Label>
                        </Checkbox.Content>
                      </Checkbox>
                    ))}
                </fieldset>
              )}
            </>
          ) : intent.action === 'requestPrimary' && (onlinePrimaryAvailable || switchOnline) ? (
            <>
              <p>
                {t(
                  switchOnline
                    ? 'settings.storageInstances.confirmOnlineSwitch'
                    : 'settings.storageInstances.confirmSwitch',
                  { instance: storageInstanceName(intent.targetId) },
                )}
              </p>
              <Checkbox isSelected={switchOnline} isDisabled={busy} onChange={setSwitchOnline}>
                <Checkbox.Content>
                  <Checkbox.Control>
                    <Checkbox.Indicator />
                  </Checkbox.Control>
                  <Label>{t('settings.storageInstances.onlineSwitch')}</Label>
                </Checkbox.Content>
              </Checkbox>
              {switchOnline && <p>{t('settings.storageInstances.onlineSwitchPagination')}</p>}
            </>
          ) : intent.action === 'retire' ? (
            <>
              <p>
                {t(
                  retireImmediately
                    ? 'settings.storageInstances.confirmImmediateCleanup'
                    : instanceActions.retire.confirmation,
                  { instance: storageInstanceName(intent.targetId) },
                )}
              </p>
              <fieldset disabled={busy || retireImmediately} className="storage-instance-form">
                {retirementFields.map(({ name, label }) => (
                  <label className="storage-instance-field" key={name}>
                    <span>{t(label)}</span>
                    <input
                      name={name}
                      type="number"
                      min={0}
                      step={1}
                      required
                      defaultValue={defaultStorageRetirementSchedule[name]}
                    />
                  </label>
                ))}
              </fieldset>
              <Checkbox
                isSelected={retireImmediately}
                isDisabled={busy}
                onChange={setRetireImmediately}
              >
                <Checkbox.Content>
                  <Checkbox.Control>
                    <Checkbox.Indicator />
                  </Checkbox.Control>
                  <Label>{t('settings.storageInstances.immediateCleanup')}</Label>
                </Checkbox.Content>
              </Checkbox>
            </>
          ) : (
            <p>
              {t(instanceActions[intent.action].confirmation, {
                instance: storageInstanceName(intent.targetId),
              })}
            </p>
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
