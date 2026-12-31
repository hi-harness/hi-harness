import type { PluginPackagePreview } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';

export function PackagePreviewDetails({ data }: { data: PluginPackagePreview }) {
  const previous = data.installed;
  const retained = previous?.permissions ?? [];
  const revoked = previous?.revoked ?? [];
  const groups = {
    added: data.permissions.filter((p) => !retained.includes(p)),
    revoked: data.permissions.filter((p) => revoked.includes(p)),
    kept: data.permissions.filter((p) => retained.includes(p) && !revoked.includes(p)),
    // Dynamic definitions can add permissions when loaded.
    removed: data.pluginId ? retained.filter((p) => !data.permissions.includes(p)) : [],
  };
  return (
    <>
      <dl className="plugin-facts">
        <dt>{t('plugins.preview.package')}</dt>
        <dd>
          <code>{data.name}</code>
        </dd>
        {data.pluginId && (
          <>
            <dt>{t('plugins.detailId')}</dt>
            <dd>
              <code>{data.pluginId}</code>
            </dd>
          </>
        )}
        <dt>{t('plugins.preview.version')}</dt>
        <dd>
          {previous && previous.version !== data.version
            ? t('plugins.preview.change', { before: previous.version, after: data.version })
            : data.version}
        </dd>
        <dt>{t('plugins.detailAuthor')}</dt>
        <dd>{data.author ?? t('plugins.notSpecified')}</dd>
        <dt>{t('plugins.detailRuntime')}</dt>
        <dd>{data.runtimeApi ?? t('plugins.notSpecified')}</dd>
        <dt>{t('plugins.preview.files')}</dt>
        <dd>{data.checkedFiles}</dd>
      </dl>
      {data.runtimeChecks && <p className="plugin-note">{t('plugins.preview.dynamic')}</p>}
      {(['added', 'revoked', 'kept', 'removed'] as const).map(
        (key) =>
          groups[key].length > 0 && (
            <section key={key}>
              <h3>{previous ? t(`plugins.preview.${key}`) : t('plugins.detailPermissions')}</h3>
              <ul>
                {groups[key].map((permission) => (
                  <li key={permission}>
                    <code>{permission}</code>
                  </li>
                ))}
              </ul>
            </section>
          ),
      )}
      {!data.permissions.length && <p className="plugin-note">{t('plugins.preview.none')}</p>}
    </>
  );
}
