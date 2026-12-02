import { t } from './locale.js';
import { Icon } from './components.js';
import { LoadingLabel } from './loading.js';
import { useEffect, useState } from 'react';
import type { ComputerUseAppGrant } from '@hh/contracts';
import { client } from './chat-client.js';

export function ComputerUseAccessPanel() {
  const [grants, setGrants] = useState<ComputerUseAppGrant[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [revoking, setRevoking] = useState('');
  useEffect(() => {
    let active = true;
    void client
      .computerUseApps()
      .then((items) => {
        if (active) {
          setGrants(items);
          setLoaded(true);
        }
      })
      .catch(() => {
        if (active) setError(t('settings.computerUseAccess.couldNotLoadAppPermissions'));
      });
    return () => {
      active = false;
    };
  }, []);
  async function revoke(id: string) {
    if (revoking) return;
    setRevoking(id);
    setError('');
    try {
      await client.revokeComputerUseApp(id);
      setGrants((items) => items.filter((item) => item.id !== id));
    } catch {
      setError(t('settings.computerUseAccess.revocationUnconfirmed'));
    } finally {
      setRevoking('');
    }
  }
  return (
    <section className="computer-use-access" aria-labelledby="local-access-title">
      <span className="local-access-icon" aria-hidden="true">
        <Icon name="shield" />
      </span>
      <div className="local-access-content">
        <div className="local-access-heading">
          <h3 id="local-access-title">
            {t('settings.computerUseAccess.computerUseAppPermissions')}
          </h3>
          {loaded && (
            <span className="settings-list-status" role="status">
              {grants.length
                ? t('settings.computerUseAccess.allowedCount', { count: grants.length })
                : t('settings.computerUseAccess.noneAllowed')}
            </span>
          )}
        </div>
        {loaded && (
          <p className="local-access-hint">
            {t(
              grants.length
                ? 'settings.computerUseAccess.theseAppsAreAlwaysAllowed'
                : 'settings.computerUseAccess.noPersistentPermissionsSelectAlways',
            )}
          </p>
        )}
        {!loaded && !error && (
          <LoadingLabel>{t('settings.computerUseAccess.loading')}</LoadingLabel>
        )}
        {error && (
          <p className="runtime-error" role="alert">
            {error}
          </p>
        )}
        {grants.length > 0 && (
          <ul className="local-access-grants">
            {grants.map((grant) => (
              <li key={grant.id}>
                <div className="settings-list-copy">
                  <strong>{grant.appName}</strong>
                  <small>
                    {t('settings.computerUseAccess.runtime', { profile: grant.profileId })}
                  </small>
                </div>
                <button
                  type="button"
                  className="settings-row-action"
                  aria-label={t('settings.computerUseAccess.revokeApp', { app: grant.appName })}
                  disabled={Boolean(revoking)}
                  onClick={() => void revoke(grant.id)}
                >
                  {revoking === grant.id ? (
                    <LoadingLabel>{t('settings.computerUseAccess.revoking')}</LoadingLabel>
                  ) : (
                    t('settings.computerUseAccess.revokeAccess')
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
