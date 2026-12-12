import { FeedbackToast } from '../../ui/result-toast.js';
import { Checkbox } from '@heroui/react/checkbox';
import { Label } from '@heroui/react/label';
import { TextArea } from '@heroui/react/textarea';
import { localizePluginDisplay } from '@hi-harness/plugin-sdk/browser';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { HoverPopover, useRowPopover } from '../../ui/hover-popover.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useState } from 'react';
import { pluginPackageSpec } from '@hi-harness/contracts/plugin';
import type {
  JsonValue,
  PluginCatalogEntry,
  PluginInstallFailure,
  PluginUpdateResult,
  PluginView,
} from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { PluginDetailsDialog } from './plugin-details.js';
import { LocalPluginTrial } from './local-plugin-trial.js';
import type { usePluginUpdates } from './plugin-updates.js';

const stateNames = {
  registered: 'plugins.state.registered',
  enabling: 'plugins.state.enabling',
  enabled: 'plugins.state.enabled',
  disabling: 'plugins.state.disabling',
  error: 'plugins.state.error',
} as const;

function packageError(name: string, result: PluginInstallFailure | PluginUpdateResult) {
  const installing = 'state' in result;
  const reason = !installing && result.error === 'update_failed' ? result.reason : result.error;
  switch (reason) {
    case 'incompatible_runtime':
      if (result.requiredRuntimeApi && result.runtimeApiVersion)
        return t(installing ? 'plugins.incompatibleInstall' : 'plugins.incompatibleRuntime', {
          name,
          required: result.requiredRuntimeApi,
          current: result.runtimeApiVersion,
        });
      break;
    case 'check_failed':
      return t('plugins.checkFailed', { name });
    case 'download_failed':
      return t('plugins.downloadFailed', { name });
    case 'invalid_package':
      return t('plugins.invalidPackage', { name });
    case 'conflict':
      return t('plugins.packageConflict', { name });
    case 'activation_failed':
      return t('plugins.activationFailed', { name });
    case 'restore_failed':
      return t('plugins.restoreFailed', { name });
  }
  return installing ? t('plugins.installFailed') : t('plugins.updateFailed', { name });
}

const grantLabels = {
  install: 'plugins.installGrantSubmit',
  update: 'plugins.updateGrantSubmit',
  rollback: 'plugins.rollbackGrantSubmit',
  reapprove: 'plugins.reapproveGrantSubmit',
} as const;

const kinds = {
  pet: 'plugins.kind.pet',
  extension: 'plugins.kind.extension',
  channel: 'plugins.kind.channel',
  decision: 'plugins.kind.decision',
  runtime: 'plugins.kind.runtime',
  'agent-definition': 'plugins.kind.agentDefinition',
  storage: 'plugins.kind.storage',
} as const;
export function PluginsPanel({
  onConnections,
  pluginUpdates,
}: {
  onConnections(): void;
  pluginUpdates: ReturnType<typeof usePluginUpdates>;
}) {
  const [catalog, setCatalog] = useState<readonly PluginCatalogEntry[]>();
  const [instances, setInstances] = useState<readonly PluginView[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState<{ message: string; blocking?: boolean }>();
  const [notice, setNotice] = useState('');
  const [inspecting, setInspecting] = useState('');
  const [stopping, setStopping] = useState('');
  const [editing, setEditing] = useState('');
  const [uninstalling, setUninstalling] = useState<{ id: string; name: string; purge: boolean }>();
  const [stale, setStale] = useState(false);
  const disabled = Boolean(busy) || stale;
  const [installing, setInstalling] = useState(false);
  const [installSpec, setInstallSpec] = useState('');
  const [review, setReview] = useState<{
    action: keyof typeof grantLabels;
    name: string;
    version: string;
    permissions: string[];
  }>();
  const [draft, setDraft] = useState('');
  const detailsFor = useRowPopover();
  const updates = stale ? undefined : pluginUpdates.snapshot;
  const observe = pluginUpdates.observe;
  useEffect(() => {
    if (catalog && !stale) observe(instances);
  }, [catalog, stale, instances, observe]);
  const errorToast = error && (
    <FeedbackToast
      tone="danger"
      blocking={Boolean(error.blocking)}
      onDismiss={() => setError(undefined)}
    >
      {error.message}
    </FeedbackToast>
  );
  async function refresh() {
    try {
      const [list, views] = await Promise.all([client.pluginCatalog(), client.plugins()]);
      setCatalog(list);
      setInstances(views.items);
      setStale(false);
    } catch {
      // A failed read cannot invalidate a confirmed mutation.
      setStale(true);
    }
  }
  useEffect(() => {
    let active = true;
    void Promise.all([client.pluginCatalog(), client.plugins()])
      .then(([list, views]) => {
        if (active) {
          setCatalog(list);
          setInstances(views.items);
        }
      })
      .catch(() => {
        if (active) setStale(true);
      });
    return () => {
      active = false;
    };
  }, []);
  async function refreshList() {
    setBusy('__refresh__');
    await refresh();
    setBusy('');
  }
  async function changed() {
    await refresh();
    window.dispatchEvent(new Event('hh-plugins-changed'));
  }
  async function action(id: string, run: () => Promise<void | 'unchanged'>) {
    setBusy(id);
    setError(undefined);
    setNotice('');
    let refreshNeeded = true;
    try {
      refreshNeeded = (await run()) !== 'unchanged';
      return refreshNeeded;
    } catch (failure) {
      // A lost response can arrive after the Runtime committed the change.
      closeInstall();
      setUninstalling(undefined);
      const code = failure instanceof Error ? failure.message : failure;
      setError(
        code === 'forbidden'
          ? { message: t('plugins.permissionDenied'), blocking: true }
          : { message: t('plugins.actionUnconfirmed') },
      );
      return false;
    } finally {
      if (refreshNeeded) await changed();
      setBusy('');
    }
  }
  function closeInstall() {
    setInstalling(false);
    setInstallSpec('');
  }
  async function submitInstall(
    spec: string,
    allow?: string[],
    operation: 'install' | 'rollback' | 'reapprove' = 'install',
  ) {
    const pkg = pluginPackageSpec(spec);
    if (!pkg || (operation !== 'install' && !pkg.version)) {
      setError({ message: t('plugins.installInvalidSpec') });
      return;
    }
    await action('__install__', async () => {
      setReview(undefined);
      const installed =
        operation === 'rollback'
          ? await client.rollbackPlugin(pkg.name, pkg.version!, allow)
          : await client.installPluginWithReview(spec, allow);
      if (installed.state === 'approval_required') {
        closeInstall();
        setReview({
          action: operation,
          name: pkg.name,
          version: installed.version,
          permissions: installed.requiredPermissions,
        });
        return 'unchanged';
      }
      if (installed.state === 'failed') {
        setError({ message: packageError(pkg.name, installed) });
        if (installed.error !== 'restore_failed' && installing) return 'unchanged';
        closeInstall();
        return;
      }
      window.dispatchEvent(new Event('hh-speech-settings-changed'));
      closeInstall();
      setNotice(
        t(
          operation === 'rollback'
            ? installed.state === 'disabled'
              ? 'plugins.rollbackDisabled'
              : 'plugins.rollbackSuccess'
            : operation === 'reapprove'
              ? 'plugins.reapproved'
              : 'plugins.installSuccess',
          { name: installed.name, version: installed.version },
        ),
      );
    });
  }
  function updatePlugin(name: string, version?: string, allow?: string[]) {
    return action(name, async () => {
      setReview(undefined);
      const [result] = await client.updatePlugins({
        name,
        ...(version && { version }),
        ...(allow && { allow }),
      });
      if (
        result?.error === 'approval_required' &&
        result.latestVersion &&
        result.requiredPermissions?.length
      ) {
        setReview({
          action: 'update',
          name,
          version: result.latestVersion,
          permissions: result.requiredPermissions,
        });
        return 'unchanged';
      } else if (result?.status === 'updated') {
        window.dispatchEvent(new Event('hh-speech-settings-changed'));
        setNotice(
          t('plugins.updatedTo', { name, version: result.latestVersion ?? result.currentVersion }),
        );
      } else if (result?.status === 'current') {
        setNotice(t('plugins.upToDate', { name, version: result.currentVersion }));
      } else {
        setError({
          message: result ? packageError(name, result) : t('plugins.updateFailed', { name }),
        });
      }
    });
  }
  function closeEditor() {
    setEditing('');
    setDraft('');
  }
  async function saveConfig() {
    let config: unknown;
    try {
      config = JSON.parse(draft);
      if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error();
    } catch {
      setError({ message: t('plugins.invalidConfig') });
      return;
    }
    const saved = await action(editing, async () => {
      await client.configurePlugin(editing, config as Record<string, JsonValue>);
    });
    if (saved) closeEditor();
  }
  const groups = new Map<keyof typeof kinds, PluginCatalogEntry[]>();
  for (const entry of catalog ?? []) {
    const kind = entry.manifest.kind;
    const entries = groups.get(kind);
    if (entries) entries.push(entry);
    else groups.set(kind, [entry]);
  }
  return (
    <section className="page plugin-manager grouped-settings">
      <div className="plugin-actions" style={{ justifyContent: 'flex-end', marginBottom: 12 }}>
        {stale && (
          <button
            type="button"
            className="settings-row-action"
            disabled={Boolean(busy)}
            onClick={() => void refreshList()}
          >
            {t('plugins.retryRefresh')}
          </button>
        )}
        <LocalPluginTrial
          disabled={disabled || !catalog}
          onChanged={async () => {
            setBusy('__trial__');
            await changed();
            window.dispatchEvent(new Event('hh-speech-settings-changed'));
            setBusy('');
          }}
        />
        <button
          type="button"
          className="settings-row-action"
          disabled={disabled || !catalog}
          onClick={() => {
            setError(undefined);
            setNotice('');
            setInstalling(true);
          }}
        >
          {t('plugins.install')}
        </button>
      </div>
      {updates?.unavailable && <p className="plugin-note">{t('plugins.autoCheckFailed')}</p>}
      {stale && (
        <FeedbackToast blocking>
          {t(catalog ? 'plugins.refreshError' : 'plugins.loadError')}
        </FeedbackToast>
      )}
      {!editing && !uninstalling && !installing && errorToast}
      {notice && !editing && !uninstalling && !installing && (
        <FeedbackToast tone="default">{notice}</FeedbackToast>
      )}
      {installing && (
        <SettingsFormDialog
          title={t('plugins.installTitle')}
          onClose={() => {
            if (!busy) {
              setError(undefined);
              closeInstall();
            }
          }}
          onSubmit={() => submitInstall(installSpec.trim())}
          submitLabel={t('plugins.installSubmit')}
          busy={Boolean(busy)}
        >
          <label className="settings-form-field">
            {t('plugins.installPackageLabel')}
            <input
              type="text"
              className="settings-input"
              value={installSpec}
              placeholder={t('plugins.installPlaceholder')}
              onChange={(event) => {
                setInstallSpec(event.target.value);
                setError(undefined);
              }}
              disabled={Boolean(busy)}
              spellCheck={false}
            />
          </label>
          <p className="plugin-note">{t('plugins.trustedCode')}</p>
          {errorToast}
        </SettingsFormDialog>
      )}
      {review && (
        <SettingsFormDialog
          title={t('plugins.reviewPermissions')}
          description={t('plugins.reviewPackage', { name: review.name, version: review.version })}
          onClose={() => {
            if (!busy) setReview(undefined);
          }}
          onSubmit={async () => {
            if (review.action === 'update')
              await updatePlugin(review.name, review.version, review.permissions);
            else
              await submitInstall(
                review.name + '@' + review.version,
                review.permissions,
                review.action,
              );
          }}
          submitLabel={t(grantLabels[review.action])}
          busy={Boolean(busy)}
        >
          <ul>
            {review.permissions.map((permission) => (
              <li key={permission}>
                <code>{permission}</code>
              </li>
            ))}
          </ul>
          <p className="plugin-note">{t('plugins.trustedCode')}</p>
        </SettingsFormDialog>
      )}
      {!catalog && !stale && (
        <p role="status">
          <LoadingLabel>{t('plugins.loading')}</LoadingLabel>
        </p>
      )}
      {Array.from(groups, ([kind, entries]) => (
        <details
          className="plugin-group settings-group ui-disclosure"
          key={kind}
          open={
            kind === 'extension' ||
            entries.some((entry) => {
              const view = instances.find((item) => item.manifest.id === entry.manifest.id);
              return Boolean(entry.removable || view?.removable || view?.developmentTrial);
            })
          }
        >
          <summary id={`plugins-kind-${kind}`}>
            <span className="plugin-group-title">
              <span>{t(kinds[kind])}</span>
              <small>{entries.length}</small>
            </span>
          </summary>
          <ul className="plugin-list">
            {entries.map((entry) => {
              const manifest = localizePluginDisplay(entry.manifest, desktopLanguage());
              const view = instances.find((item) => item.manifest.id === manifest.id);
              const locked = view?.configurationSource === 'file';
              const removable =
                Boolean(entry.removable || view?.removable) && !locked && !view?.developmentTrial;
              const packageName = entry.packageName ?? view?.packageName;
              const hint =
                removable &&
                updates?.results.find(
                  (item) =>
                    item.pluginId === manifest.id &&
                    item.name === packageName &&
                    item.currentVersion === manifest.version,
                );
              const enabled = view?.desiredEnabled || view?.state === 'enabled';
              const revoked = Boolean(removable && packageName && view?.details?.revoked.length);
              const state = view
                ? t(stateNames[view.state])
                : entry.installation?.state === 'error'
                  ? t('plugins.state.unavailable')
                  : t('plugins.state.installed');
              const requestReview = async () => {
                setInspecting('');
                if (packageName)
                  await submitInstall(packageName + '@' + manifest.version, undefined, 'reapprove');
              };
              const name = manifest.name ?? manifest.id;
              const issue = Boolean(view?.error || entry.installation?.error);
              const note = locked
                ? t('plugins.fileManaged')
                : enabled
                  ? t('plugins.disableToEdit')
                  : !view && manifest.kind !== 'channel'
                    ? t('plugins.serviceManaged')
                    : null;
              return (
                <li className="plugin-item" key={manifest.id}>
                  <HoverPopover
                    {...detailsFor(manifest.id)}
                    kind="description"
                    className="plugin-details"
                    trigger={
                      <button type="button" className="plugin-identity">
                        <strong>{name}</strong>
                        <small>
                          {manifest.version}
                          {manifest.ui && <> · {t('plugins.hasInterface')}</>}
                          {view?.developmentTrial && <> · {t('plugins.sourceTrial')}</>}
                        </small>
                        {hint && hint.status === 'available' && hint.latestVersion && (
                          <small role="status" className="plugin-update-hint">
                            {t('plugins.updateAvailable', { version: hint.latestVersion })}
                          </small>
                        )}
                        {hint && hint.status === 'failed' && (
                          <small>{packageError(hint.name, hint)}</small>
                        )}
                      </button>
                    }
                  >
                    <p>{manifest.description || manifest.id}</p>
                    {issue && <p className="runtime-error">{t('plugins.issue')}</p>}
                    {note && <p className="plugin-note">{note}</p>}
                  </HoverPopover>
                  <div className="plugin-actions">
                    <span
                      className={
                        'plugin-state' +
                        (view?.state === 'error' || entry.installation?.state === 'error'
                          ? ' danger'
                          : '')
                      }
                    >
                      {state}
                    </span>
                    <button
                      type="button"
                      className="settings-row-action"
                      aria-label={t('plugins.inspect', { name })}
                      disabled={Boolean(busy)}
                      onClick={() => {
                        setError(undefined);
                        setNotice('');
                        setInspecting(manifest.id);
                      }}
                    >
                      {t('plugins.details')}
                    </button>
                    {view ? (
                      <>
                        <button
                          type="button"
                          className="settings-row-action"
                          disabled={disabled || locked || manifest.implementation === 'scaffold'}
                          onClick={() =>
                            revoked
                              ? void requestReview()
                              : void action(manifest.id, async () => {
                                  await client.setPluginEnabled(manifest.id, !enabled);
                                  window.dispatchEvent(new Event('hh-speech-settings-changed'));
                                })
                          }
                        >
                          {busy === manifest.id ? (
                            <LoadingLabel>{t('plugins.working')}</LoadingLabel>
                          ) : (
                            t(
                              revoked
                                ? 'plugins.reapprove'
                                : enabled
                                  ? 'plugins.disable'
                                  : 'plugins.enable',
                            )
                          )}
                        </button>
                        <button
                          type="button"
                          className="settings-row-action"
                          disabled={disabled || locked || enabled}
                          onClick={() => {
                            setError(undefined);
                            setNotice('');
                            setDraft(JSON.stringify(view.config, null, 2));
                            setEditing(manifest.id);
                          }}
                        >
                          {t('plugins.configure')}
                        </button>
                      </>
                    ) : (
                      manifest.kind === 'channel' && (
                        <button
                          type="button"
                          className="settings-row-action"
                          onClick={onConnections}
                        >
                          {t('plugins.manageConnections')}
                        </button>
                      )
                    )}
                    {view?.developmentTrial?.removable && (
                      <button
                        type="button"
                        className="settings-row-action danger"
                        disabled={disabled}
                        onClick={() => {
                          setError(undefined);
                          setNotice('');
                          setStopping(manifest.id);
                        }}
                      >
                        {t('plugins.stopTrial')}
                      </button>
                    )}
                    {removable && packageName && (
                      <button
                        type="button"
                        className="settings-row-action"
                        disabled={disabled}
                        onClick={() => void updatePlugin(packageName)}
                      >
                        {t('plugins.update')}
                      </button>
                    )}
                    {removable && (
                      <button
                        type="button"
                        className="settings-row-action danger"
                        disabled={disabled}
                        onClick={() => {
                          setError(undefined);
                          setNotice('');
                          setUninstalling({ id: manifest.id, name, purge: false });
                        }}
                      >
                        {t('plugins.uninstall')}
                      </button>
                    )}
                  </div>
                  {inspecting === manifest.id && (
                    <PluginDetailsDialog
                      name={name}
                      entry={{ ...entry, manifest }}
                      view={view}
                      state={state}
                      note={issue ? t('plugins.issue') : note}
                      busy={Boolean(busy)}
                      stale={stale}
                      onClose={() => setInspecting('')}
                      onRefresh={refreshList}
                      onReview={requestReview}
                      onRevoke={async (permission) => {
                        setInspecting('');
                        await action(manifest.id, async () => {
                          await client.revokePluginPermissions(manifest.id, [permission]);
                          window.dispatchEvent(new Event('hh-speech-settings-changed'));
                          setNotice(t('plugins.revokedNotice', { name, permission }));
                        });
                      }}
                      onRollback={async (version) => {
                        setInspecting('');
                        if (packageName)
                          await submitInstall(packageName + '@' + version, undefined, 'rollback');
                      }}
                    />
                  )}
                  {stopping === manifest.id && (
                    <SettingsFormDialog
                      title={t('plugins.stopTrialTitle', { name })}
                      submitLabel={t('plugins.stopTrial')}
                      busy={Boolean(busy)}
                      submitDisabled={stale}
                      onClose={() => setStopping('')}
                      onSubmit={async () => {
                        setStopping('');
                        await action(manifest.id, async () => {
                          await client.stopPluginTrial(manifest.id);
                          window.dispatchEvent(new Event('hh-speech-settings-changed'));
                          setNotice(t('plugins.stoppedTrial', { name }));
                        });
                      }}
                    >
                      <p>{t('plugins.stopTrialHelp')}</p>
                    </SettingsFormDialog>
                  )}
                  {editing === manifest.id && view && (
                    <SettingsFormDialog
                      title={t('plugins.configureName', { name })}
                      onClose={() => {
                        setError(undefined);
                        closeEditor();
                      }}
                      onSubmit={saveConfig}
                      submitLabel={t('plugins.saveConfig')}
                      submitDisabled={stale}
                      busy={Boolean(busy)}
                    >
                      <label className="settings-form-field">
                        {t('plugins.configLabel')}
                        <TextArea
                          variant="secondary"
                          className="plugin-config-input"
                          value={draft}
                          onChange={(event) => {
                            setDraft(event.target.value);
                            setError(undefined);
                          }}
                          rows={6}
                          disabled={Boolean(busy)}
                          spellCheck={false}
                        />
                      </label>
                      <p className="plugin-note">{t('plugins.credentialsHelp')}</p>
                      {errorToast}
                    </SettingsFormDialog>
                  )}
                  {uninstalling?.id === manifest.id && (
                    <SettingsFormDialog
                      title={t('plugins.uninstallName', { name: uninstalling.name })}
                      onClose={() => {
                        if (!busy) {
                          setError(undefined);
                          setUninstalling(undefined);
                        }
                      }}
                      onSubmit={async () => {
                        const { id, name, purge } = uninstalling;
                        await action(id, async () => {
                          const removed = await client.uninstallPlugin(id, { by: 'id', purge });
                          window.dispatchEvent(new Event('hh-speech-settings-changed'));
                          setUninstalling(undefined);
                          setNotice(
                            t(
                              removed.data === 'purged'
                                ? 'plugins.uninstallPurged'
                                : 'plugins.uninstallRetained',
                              { name },
                            ),
                          );
                        });
                      }}
                      submitLabel={t('plugins.confirmUninstall')}
                      busy={Boolean(busy)}
                    >
                      <p className="plugin-note">{t('plugins.uninstallConfirm')}</p>
                      <Checkbox
                        isDisabled={Boolean(busy)}
                        isSelected={uninstalling.purge}
                        onChange={(purge) => setUninstalling({ ...uninstalling, purge })}
                      >
                        <Checkbox.Content>
                          <Checkbox.Control>
                            <Checkbox.Indicator />
                          </Checkbox.Control>
                          <Label>{t('plugins.uninstallPurge')}</Label>
                        </Checkbox.Content>
                      </Checkbox>
                      {uninstalling.purge && (
                        <p className="plugin-note">{t('plugins.uninstallPurgeHelp')}</p>
                      )}
                    </SettingsFormDialog>
                  )}
                </li>
              );
            })}
          </ul>
        </details>
      ))}
    </section>
  );
}
