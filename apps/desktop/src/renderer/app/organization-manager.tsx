import { useEffect, useId, useState } from 'react';
import { pluginPackageSpec } from '@hi-harness/contracts';
import { localizePluginDisplay } from '@hi-harness/plugin-sdk/browser';
import {
  changeOrganization,
  checkOrganizationUpdate,
  readOrganizationStatus,
  type OrganizationChange,
  type OrganizationDetails,
  type OrganizationSource,
  type OrganizationStatus,
  type OrganizationUpdate,
} from '../host/organization.js';
import { t, useDesktopLanguage } from '../i18n/locale.js';
import type { MessageKey } from '../i18n/locale-messages.js';
import { SettingsFormDialog } from '../pages/settings/settings-form-dialog.js';
import { SettingsFormGroup, SettingsFormRow } from '../pages/settings/settings-form-row.js';
import { Icon } from '../ui/components.js';
import { LoadingLabel } from '../ui/loading.js';
import { FeedbackToast, useResultToast } from '../ui/result-toast.js';
import './organization-manager.css';

const permissions: Record<string, MessageKey> = {
  login: 'organization.permission.login',
  models: 'organization.permission.models',
  channels: 'organization.permission.channels',
  conversation: 'organization.permission.conversation',
  skills: 'organization.permission.skills',
  shell: 'organization.permission.shell',
  memory: 'organization.permission.memory',
  diagnostics: 'organization.permission.diagnostics',
  telemetry: 'organization.permission.telemetry',
};

const kinds = {
  channel: ['plug-connection', 'plugins.kind.channel'],
  extension: ['puzzle', 'plugins.kind.extension'],
  decision: ['chip', 'plugins.kind.decision'],
} as const;

function Contents({ details }: { details: OrganizationDetails }) {
  const language = useDesktopLanguage();
  return (
    <SettingsFormGroup>
      <SettingsFormRow label={t('organization.contents', { count: details.plugins.length })}>
        <ul className="organization-plugins">
          {details.plugins.map((plugin) => {
            const [icon, label] = kinds[plugin.kind];
            return (
              <li key={plugin.id} data-ui-tooltip={plugin.id}>
                <Icon name={icon} />
                <span>
                  {localizePluginDisplay(plugin, language).name}
                  <small>{t(label)}</small>
                </span>
              </li>
            );
          })}
        </ul>
      </SettingsFormRow>
      <SettingsFormRow
        label={t('organization.permissions')}
        description={details.permissions
          .map((value) => (permissions[value] ? t(permissions[value]) : value))
          .join(language === 'zh-CN' ? '、' : ', ')}
      />
    </SettingsFormGroup>
  );
}

function SourceForm({
  busy,
  current,
  cancel,
  submit,
}: {
  busy: boolean;
  current: OrganizationSource | undefined;
  cancel(): void;
  submit(input: OrganizationSource): void;
}) {
  const [registry, setRegistry] = useState(current?.registry ?? '');
  const [packageName, setPackageName] = useState(current?.packageName ?? '');
  const [invalid, setInvalid] = useState<'registry' | 'packageName'>();
  const source = registry.trim();
  const name = packageName.trim();
  const url = URL.canParse(source) ? new URL(source) : undefined;
  const unchanged =
    current && current.packageName === name && url?.href.replace(/\/*$/, '/') === current.registry;
  return (
    <form
      className="organization-install settings-form-group"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || unchanged) return;
        const invalidField =
          !url ||
          !/^https:\/\//i.test(source) ||
          url.username ||
          url.password ||
          /[\s\\?#]/.test(source)
            ? 'registry'
            : pluginPackageSpec(name)?.name !== name
              ? 'packageName'
              : undefined;
        setInvalid(invalidField);
        if (invalidField) {
          event.currentTarget
            .querySelector<HTMLInputElement>('[name="' + invalidField + '"]')
            ?.focus();
          return;
        }
        submit({ registry: source, packageName: name });
      }}
    >
      <div>
        <h3 className="settings-form-label">
          {t(current ? 'organization.changeSource' : 'organization.empty')}
        </h3>
        <p className="settings-form-description">
          {t(current ? 'organization.changeSourceHint' : 'organization.intro')}
        </p>
      </div>
      <label>
        {t('organization.registry')}
        <input
          className="settings-input"
          type="url"
          name="registry"
          placeholder="https://registry.example.com/"
          maxLength={2048}
          autoCapitalize="none"
          spellCheck={false}
          autoComplete="off"
          autoFocus={Boolean(current)}
          value={registry}
          required
          disabled={busy}
          aria-invalid={invalid === 'registry'}
          onChange={(event) => {
            setRegistry(event.currentTarget.value);
            setInvalid(undefined);
          }}
        />
      </label>
      <label>
        {t('organization.packageName')}
        <input
          className="settings-input"
          name="packageName"
          type="text"
          placeholder="@example/organization"
          maxLength={214}
          autoCapitalize="none"
          spellCheck={false}
          autoComplete="off"
          value={packageName}
          required
          disabled={busy}
          aria-invalid={invalid === 'packageName'}
          onChange={(event) => {
            setPackageName(event.currentTarget.value);
            setInvalid(undefined);
          }}
        />
      </label>
      {invalid && (
        <p role="alert">
          {t(invalid === 'registry' ? 'organization.invalidRegistry' : 'organization.invalidName')}
        </p>
      )}
      <div className="settings-inline-actions">
        {current && (
          <button type="button" className="settings-row-action" disabled={busy} onClick={cancel}>
            {t('desktop.action.cancel')}
          </button>
        )}
        <button type="submit" className="pill primary" disabled={busy || unchanged}>
          {busy ? (
            <LoadingLabel>{t('organization.preparing')}</LoadingLabel>
          ) : (
            t(current ? 'organization.reviewSource' : 'organization.install')
          )}
        </button>
      </div>
    </form>
  );
}

function updateDescription(result?: OrganizationUpdate) {
  if (!result) return t('settings.version.unchecked');
  return result.available
    ? t('settings.version.available', { version: result.version })
    : t('organization.upToDate');
}

export function OrganizationSettings() {
  const [state, setState] = useState<OrganizationStatus>();
  const [editingSource, setEditingSource] = useState<OrganizationSource>();
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<OrganizationChange | 'check'>();
  const [update, setUpdate] = useState<OrganizationUpdate>();
  const { toast, showToast, dismissToast } = useResultToast('danger');

  useEffect(() => {
    let current = true;
    void readOrganizationStatus().then(
      (value) => {
        if (current) setState(value);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [retry]);

  function refresh() {
    setEditingSource(undefined);
    setUpdate(undefined);
    setFailed(false);
    setState(undefined);
    setRetry((value) => value + 1);
  }

  async function act(action: OrganizationChange | 'check') {
    if (busy || !state) return;
    setBusy(action);
    dismissToast();
    try {
      if (action === 'check') {
        const result = await checkOrganizationUpdate();
        if (result.revision !== state.active?.revision) {
          refresh();
          showToast(t('organization.changed'));
        } else setUpdate(result);
      } else if (await changeOrganization(action)) {
        refresh();
      }
    } catch {
      if (action === 'check') {
        setUpdate(undefined);
        showToast(t('organization.onlineFailed'));
      } else if (typeof action === 'object' && action.action === 'changeSource') {
        showToast(t('organization.changeSourceFailed'));
      } else {
        if (typeof action === 'string') refresh();
        showToast(
          t(
            typeof action === 'object' || action === 'update'
              ? 'organization.npmFailed'
              : 'organization.failed',
          ),
        );
      }
    } finally {
      setBusy(undefined);
    }
  }

  const { active, details, personal, previous, pending } = state ?? {};
  const source = active?.source;
  const running = window.__hhOrganization;
  const restart =
    pending ||
    (personal
      ? Boolean(running)
      : running?.version !== active?.version || running?.id !== active?.id);
  const button = (action: OrganizationChange | 'check', label: string, primary = false) => (
    <button
      type="button"
      className={primary ? 'pill primary' : 'settings-row-action'}
      disabled={!!busy}
      onClick={() => void act(action)}
    >
      {busy === action ? (
        <LoadingLabel>{action === 'check' ? t('settings.version.checking') : label}</LoadingLabel>
      ) : (
        label
      )}
    </button>
  );
  const retryButton = (
    <button type="button" className="settings-row-action" disabled={!!busy} onClick={refresh}>
      {t('organization.retry')}
    </button>
  );

  return (
    <section className="grouped-settings organization-settings">
      {toast}
      {failed ? (
        <>
          <FeedbackToast tone="danger">{t('organization.loadFailed')}</FeedbackToast>
          <SettingsFormRow label={t('organization.loadFailed')} action={retryButton} />
        </>
      ) : !state ? (
        <span role="status">
          <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
        </span>
      ) : (
        <>
          {restart && (
            <p className="organization-restart" role="status">
              {t('organization.restart')}
            </p>
          )}
          {!active || editingSource ? (
            <SourceForm
              busy={!!busy}
              current={editingSource}
              cancel={() => {
                dismissToast();
                setEditingSource(undefined);
              }}
              submit={(input) =>
                void act({ action: editingSource ? 'changeSource' : 'install', ...input })
              }
            />
          ) : (
            <>
              <SettingsFormGroup>
                <SettingsFormRow
                  label={
                    <span className="organization-name">
                      {details?.name ?? active.id}
                      <small>{t('organization.version', { version: active.version })}</small>
                    </span>
                  }
                  description={t(
                    restart
                      ? personal
                        ? 'organization.nextPersonal'
                        : 'organization.nextOrg'
                      : state.sharedHistory
                        ? 'organization.sharedMode'
                        : personal
                          ? 'organization.personalMode'
                          : 'organization.orgMode',
                  )}
                  action={
                    personal
                      ? details && button('enable', t('organization.enable'))
                      : button('personal', t('organization.personal'))
                  }
                />
                {details ? (
                  <SettingsFormRow
                    label={t('organization.updates')}
                    description={
                      <span role="status">
                        {source ? updateDescription(update) : t('organization.legacy')}
                      </span>
                    }
                    action={
                      source && (
                        <div className="settings-inline-actions">
                          {button('check', t('settings.version.check'))}
                          {update?.available &&
                            button('update', t('settings.version.update'), true)}
                        </div>
                      )
                    }
                  />
                ) : (
                  <SettingsFormRow
                    label={t('organization.unverified')}
                    description={t('organization.recover')}
                    action={retryButton}
                  />
                )}
                {source && (
                  <SettingsFormRow
                    label={source.packageName}
                    description={source.registry}
                    action={
                      <button
                        type="button"
                        className="settings-row-action"
                        disabled={!!busy}
                        onClick={() => {
                          dismissToast();
                          setEditingSource(source);
                        }}
                      >
                        {t('organization.changeSource')}
                      </button>
                    }
                  />
                )}
              </SettingsFormGroup>
              {details && <Contents details={details} />}
              <SettingsFormGroup>
                <SettingsFormRow
                  label={t('organization.manage')}
                  action={
                    <div className="settings-inline-actions">
                      {previous &&
                        button(
                          'rollback',
                          previous.version === active.version
                            ? t('organization.restoreSource')
                            : t('organization.rollback', { version: previous.version }),
                        )}
                      {button('uninstall', t('organization.uninstall'))}
                    </div>
                  }
                />
              </SettingsFormGroup>
            </>
          )}
        </>
      )}
    </section>
  );
}

// Welcome and first-login screens do not have a settings sidebar.
export function OrganizationManager({ welcome = false }: { welcome?: boolean }) {
  const [open, setOpen] = useState(false);
  const hint = useId();
  if (typeof window === 'undefined' || !window.__hhOrganizationManager) return null;
  return (
    <>
      <button
        type="button"
        className={
          welcome ? 'settings-form-group setup-suite organization-launch' : 'organization-tool'
        }
        aria-label={t('organization.title')}
        aria-describedby={welcome ? hint : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        {welcome ? (
          <>
            <span className="permission-icon">
              <Icon name="graph" />
            </span>
            <span className="organization-launch-copy">
              <strong>{t('organization.title')}</strong>
              <span id={hint}>{t('organization.welcomeHint')}</span>
            </span>
            <Icon name="arrow" />
          </>
        ) : (
          <>
            <Icon name="graph" />
            {t('organization.title')}
          </>
        )}
      </button>
      {open && (
        <SettingsFormDialog title={t('organization.title')} onClose={() => setOpen(false)}>
          <OrganizationSettings />
        </SettingsFormDialog>
      )}
    </>
  );
}
