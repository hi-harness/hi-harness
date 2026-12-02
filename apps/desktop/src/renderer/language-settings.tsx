import { desktopBridge } from './desktop-bridge.js';
import { useEffect, useState } from 'react';
import {
  desktopLanguage,
  isDesktopLanguage,
  preferredDesktopLanguage,
  saveDesktopLanguage,
  t,
} from './locale.js';
import { Icon } from './components.js';
import { UiSelect } from './ui-select.js';

const options = [
  { value: 'zh-CN', label: '简体中文', prefix: '🇨🇳' },
  { value: 'en', label: 'English', prefix: '🇺🇸' },
] as const;

export function LanguageSettings({ login = false, disabled = false } = {}) {
  const label = t('settings.language.label');
  const [preferred, setPreferred] = useState(preferredDesktopLanguage);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartFailed, setRestartFailed] = useState(false);
  const native = desktopBridge();
  const changed = preferred !== desktopLanguage();

  useEffect(() => {
    function failure() {
      setRestarting(false);
      setRestartFailed(true);
    }
    window.addEventListener('hh-language-restart-failed', failure);
    return () => window.removeEventListener('hh-language-restart-failed', failure);
  }, []);

  async function restart() {
    setRestarting(true);
    setRestartFailed(false);
    try {
      if (native) await native.postMessage({ method: 'restartDesktopForLanguage' });
      else window.location.reload();
    } catch {
      setRestarting(false);
      setRestartFailed(true);
    }
  }

  async function change(value: string) {
    if (!isDesktopLanguage(value) || busy || value === preferred) return;
    setBusy(true);
    setFailed(false);
    setRestartFailed(false);
    try {
      await saveDesktopLanguage(value);
      setPreferred(value);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className={'language-settings' + (login ? ' login-language-settings' : '')}
      aria-label={label}
    >
      {!login && <h3>{label}</h3>}
      <div className="language-settings-actions">
        <UiSelect
          label={label}
          accessibleLabel={
            login
              ? label +
                ' · ' +
                (options.find(({ value }) => value === preferred)?.label ?? preferred)
              : label
          }
          appearance="compact"
          triggerIcon={login ? <Icon name="globe" /> : undefined}
          hideTriggerValue={login}
          value={preferred}
          options={options}
          disabled={disabled || busy || restarting}
          onChange={(value) => void change(value)}
        />
        {changed && (
          <button
            className="pill primary"
            type="button"
            disabled={disabled || busy || restarting}
            onClick={() => void restart()}
          >
            {restarting
              ? t('settings.language.restarting')
              : native
                ? t('settings.language.restartNow')
                : t('settings.language.reloadNow')}
          </button>
        )}
      </div>
      {failed && <p role="alert">{t('settings.language.saveFailed')}</p>}
      {restartFailed && <p role="alert">{t('settings.language.restartFailed')}</p>}
      {changed && !restarting && !restartFailed && (
        <p className="muted" role="status">
          {t('settings.language.restart')}
        </p>
      )}
    </section>
  );
}
