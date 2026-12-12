import { useState } from 'react';
import type { PluginCatalogEntry, PluginView } from '@hi-harness/contracts';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import './plugin-details.css';

const eventLabels = {
  activate: 'plugins.log.activate',
  disable: 'plugins.log.disable',
  update: 'plugins.log.update',
  rollback: 'plugins.log.rollback',
  revoke: 'plugins.log.revoke',
  error: 'plugins.log.error',
} as const;
const diagnosticLabels = {
  incompatible_runtime: 'plugins.log.incompatible',
  download_failed: 'plugins.log.download',
  activation_failed: 'plugins.log.activation',
  invalid_package: 'plugins.log.invalid',
  conflict: 'plugins.log.conflict',
  restore_failed: 'plugins.log.restore',
  hook_failed: 'plugins.log.hook',
  resource_failed: 'plugins.log.resource',
  cleanup_failed: 'plugins.log.cleanup',
  check_failed: 'plugins.log.check',
  http_failed: 'plugins.log.http',
  tool_failed: 'plugins.log.tool',
} as const;

type Confirmation =
  | { action: 'rollback'; version: string }
  | { action: 'revoke'; permission: string };
export function PluginDetailsDialog({
  name,
  entry,
  view,
  state,
  note,
  busy,
  stale,
  onClose,
  onRefresh,
  onRevoke,
  onRollback,
  onReview,
}: {
  name: string;
  entry: PluginCatalogEntry;
  view: PluginView | undefined;
  state: string;
  note: string | null;
  busy: boolean;
  stale: boolean;
  onClose(): void;
  onRefresh(): Promise<void>;
  onRevoke(permission: string): Promise<void>;
  onRollback(version: string): Promise<void>;
  onReview(): Promise<void>;
}) {
  const [confirm, setConfirm] = useState<Confirmation>();
  const details = view?.details;
  const manifest = entry.manifest;
  const packageName = view?.packageName ?? entry.packageName;
  const managed = Boolean(
    packageName &&
      view?.installationId &&
      (entry.removable || view?.removable) &&
      view?.configurationSource !== 'file' &&
      !view?.developmentTrial,
  );
  const permissions = details?.permissions ?? view?.grants ?? manifest.capabilities ?? [];
  const revoked = details?.revoked ?? [];
  const disabled = busy || stale;
  if (confirm) {
    const rollback = confirm.action === 'rollback';
    return (
      <SettingsFormDialog
        key={confirm.action}
        title={t(rollback ? 'plugins.rollbackTitle' : 'plugins.revokeTitle', { name })}
        busy={busy}
        submitDisabled={stale}
        submitLabel={t(rollback ? 'plugins.confirmRollback' : 'plugins.confirmRevoke')}
        onClose={() => setConfirm(undefined)}
        onSubmit={() => (rollback ? onRollback(confirm.version) : onRevoke(confirm.permission))}
      >
        {rollback ? (
          <>
            <p>
              {t('plugins.rollbackHelp', {
                name: packageName!,
                current: manifest.version,
                version: confirm.version,
              })}
            </p>
            <p className="plugin-note">{t('plugins.trustedCode')}</p>
          </>
        ) : (
          <>
            <code>{confirm.permission}</code>
            <p>{t('plugins.revokeHelp')}</p>
          </>
        )}
      </SettingsFormDialog>
    );
  }
  const source = view?.developmentTrial
    ? t('plugins.sourceTrial')
    : managed
      ? t('plugins.sourceNpm')
      : t('plugins.sourceBundled');
  return (
    <SettingsFormDialog
      key="details"
      className="plugin-details-dialog"
      title={name}
      description={manifest.description}
      onClose={() => {
        if (!busy) onClose();
      }}
      headerActions={
        <button
          type="button"
          className="settings-row-action"
          onClick={() => void onRefresh()}
          disabled={busy}
        >
          {t('plugins.retryRefresh')}
        </button>
      }
    >
      <dl className="plugin-facts">
        <dt>{t('plugins.detailId')}</dt>
        <dd>
          <code>{manifest.id}</code>
        </dd>
        <dt>{t('plugins.detailSource')}</dt>
        <dd>
          {source}
          {packageName && (
            <>
              {' '}
              · <code>{packageName}</code>
            </>
          )}
        </dd>
        <dt>{t('plugins.detailAuthor')}</dt>
        <dd>{details?.author || t('plugins.notSpecified')}</dd>
        <dt>{t('plugins.detailVersion')}</dt>
        <dd>{manifest.version}</dd>
        <dt>{t('plugins.detailRuntime')}</dt>
        <dd>{details?.runtimeApi ?? t('plugins.notSpecified')}</dd>
        <dt>{t('plugins.detailState')}</dt>
        <dd>{state}</dd>
        {details?.activationMs !== undefined && (
          <>
            <dt>{t('plugins.detailDuration')}</dt>
            <dd>{t('plugins.milliseconds', { value: details.activationMs })}</dd>
          </>
        )}
      </dl>
      {note && <p className="plugin-note">{note}</p>}
      {stale && <p role="alert">{t('plugins.refreshError')}</p>}
      <section>
        <h3>{t('plugins.detailPermissions')}</h3>
        {permissions.length ? (
          <ul>
            {permissions.map((permission) => (
              <li key={permission}>
                <code>{permission}</code>
                {revoked.includes(permission) ? (
                  <span>{t('plugins.permissionRevoked')}</span>
                ) : managed && details ? (
                  <button
                    type="button"
                    className="settings-row-action danger"
                    disabled={disabled}
                    aria-label={t('plugins.revokePermission', { permission })}
                    onClick={() => setConfirm({ action: 'revoke', permission })}
                  >
                    {t('plugins.revoke')}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="plugin-note">{t('plugins.permissionsEmpty')}</p>
        )}
        {!!details?.addedPermissions.length && (
          <p>{t('plugins.permissionsAdded', { values: details.addedPermissions.join(', ') })}</p>
        )}
        {!!details?.removedPermissions.length && (
          <p>
            {t('plugins.permissionsRemoved', { values: details.removedPermissions.join(', ') })}
          </p>
        )}
        {managed && revoked.length > 0 && (
          <button
            type="button"
            className="settings-row-action"
            disabled={disabled}
            onClick={() => void onReview()}
          >
            {t('plugins.reapprove')}
          </button>
        )}
      </section>
      {managed && details && (
        <section>
          <h3>{t('plugins.history')}</h3>
          {details.history.length ? (
            <ul>
              {details.history.map((version) => (
                <li key={version}>
                  <code>{version}</code>
                  <button
                    type="button"
                    className="settings-row-action"
                    disabled={disabled}
                    aria-label={t('plugins.rollbackVersion', { version })}
                    onClick={() => setConfirm({ action: 'rollback', version })}
                  >
                    {t('plugins.rollback')}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="plugin-note">{t('plugins.historyEmpty')}</p>
          )}
        </section>
      )}
      <section>
        <h3>{t('plugins.diagnostics')}</h3>
        {details?.diagnostics.length ? (
          <ol>
            {details.diagnostics.map(({ at, event, code }, index) => (
              <li key={index}>
                <time dateTime={at}>{new Date(at).toLocaleString(desktopLanguage())}</time>
                <span>
                  {t(eventLabels[event])}
                  {code && <> · {t(diagnosticLabels[code])}</>}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="plugin-note">{t('plugins.diagnosticsEmpty')}</p>
        )}
      </section>
    </SettingsFormDialog>
  );
}
