import { transitionLanguage } from './setup-transition.js';
import { useState } from 'react';
import { useDesktopLanguage, isDesktopLanguage, saveDesktopLanguage, t } from './locale.js';
import { UiSelect } from './ui-select.js';

const options = [
  { value: 'zh-CN', label: '简体中文', prefix: '🇨🇳' },
  { value: 'en', label: 'English', prefix: '🇺🇸' },
] as const;

export function LanguageSettings({ login = false, disabled = false } = {}) {
  const label = t('settings.language.label');
  const preferred = useDesktopLanguage();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function change(value: string) {
    if (!isDesktopLanguage(value) || busy || value === preferred) return;
    setBusy(true);
    setFailed(false);
    try {
      await saveDesktopLanguage(value, transitionLanguage);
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
          triggerIcon={
            <span aria-hidden="true">
              {options.find((item) => item.value === preferred)?.prefix}
            </span>
          }
          value={preferred}
          options={options}
          disabled={disabled || busy}
          onChange={(value) => void change(value)}
        />
      </div>
      {failed && <p role="alert">{t('settings.language.saveFailed')}</p>}
    </section>
  );
}
