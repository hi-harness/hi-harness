import { t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../ui/components.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import {
  notificationSubscriptions,
  setNotificationSubscription,
  addNotificationApplication,
  removeNotificationApplication,
  type NotificationSubscriptions,
} from '../../host/native-channels.js';

/** The installed device capability supplies the app picker and owns its preferences. */
export function NotificationApplicationList({
  diskAccess,
  onSaved,
}: {
  diskAccess: 'granted' | 'required' | 'unavailable';
  onSaved(count: number): void;
}) {
  const [showPermissionNotice, setShowPermissionNotice] = useState(false);
  const [subscriptions, setSubscriptions] = useState<NotificationSubscriptions>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    void notificationSubscriptions().then(
      (value) => {
        if (mounted.current) setSubscriptions(value);
      },
      () => {
        if (mounted.current)
          setError(t('settings.notificationSubscriptions.couldNotLoadAppsReopen'));
      },
    );
    return () => {
      mounted.current = false;
    };
  }, []);

  async function save(action: () => Promise<NotificationSubscriptions>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const value = await action();
      if (mounted.current) {
        setSubscriptions(value);
        onSaved(value.selectedCount);
      }
    } catch {
      if (mounted.current)
        setError(t('settings.notificationSubscriptions.couldNotSaveAppSettings'));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <section className="notification-subscriptions">
      <div className="notification-subscriptions-heading">
        <h3>{t('settings.notificationSubscriptions.subscribedApps')}</h3>
        {subscriptions && subscriptions.applications.length > 0 && (
          <small>
            {t('settings.notificationSubscriptions.enabled', {
              count: subscriptions.selectedCount,
            })}
          </small>
        )}
        <button
          className="notification-add"
          type="button"
          disabled={
            busy || diskAccess === 'unavailable' || (diskAccess === 'granted' && !subscriptions)
          }
          aria-disabled={diskAccess === 'required' || undefined}
          onClick={() => {
            if (diskAccess === 'required') {
              setShowPermissionNotice(true);
              return;
            }
            void save(addNotificationApplication);
          }}
        >
          {t('settings.notificationSubscriptions.addApp')}
        </button>
      </div>
      {diskAccess === 'required' && showPermissionNotice && (
        <FeedbackToast blocking onDismiss={() => setShowPermissionNotice(false)}>
          {t('settings.notificationSubscriptions.grantDiskAccessFirst')}
        </FeedbackToast>
      )}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {!subscriptions && !error && (
        <p role="status">
          <LoadingLabel>{t('settings.notificationSubscriptions.loadingApps')}</LoadingLabel>
        </p>
      )}
      {subscriptions && (
        <div className="notification-app-list" aria-busy={busy}>
          {subscriptions.applications.map((app) => (
            <div className="notification-app-row" key={app.appId}>
              <span className="notification-app-icon">
                {app.icon ? <img src={app.icon} alt="" /> : <Icon name="computer" />}
              </span>
              <span className="notification-app-name" data-ui-tooltip={app.name}>
                {app.name}
              </span>
              <button
                type="button"
                className="notification-app-remove"
                aria-label={t('settings.notificationSubscriptions.removeApp', { name: app.name })}
                data-ui-tooltip={t('settings.notificationSubscriptions.removeApp', {
                  name: app.name,
                })}
                disabled={busy}
                onClick={() => void save(() => removeNotificationApplication(app.appId))}
              >
                <Icon name="trash" />
              </button>
              <UiSwitch
                type="button"
                role="switch"
                checked={app.enabled}
                aria-label={t('settings.notificationSubscriptions.subscribeToNotificationsFrom', {
                  name: app.name,
                })}
                disabled={busy}
                onClick={() =>
                  void save(() => setNotificationSubscription(app.appId, !app.enabled))
                }
              />
            </div>
          ))}
          {subscriptions.applications.length === 0 && (
            <p className="notification-app-empty">
              {t('settings.notificationSubscriptions.empty')}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
