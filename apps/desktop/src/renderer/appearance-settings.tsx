import { useId } from 'react';
import { setDesktopColorMode, useDesktopColorMode } from './desktop-color-mode.js';
import { t } from './locale.js';
import { SettingsFormRow } from './settings-form-row.js';
import { UiSwitch } from './ui-switch.js';

export function AppearanceSettings() {
  const mode = useDesktopColorMode();
  const labelId = useId();

  return (
    <SettingsFormRow
      className="appearance-settings"
      label={t('settings.appearance.darkMode')}
      labelId={labelId}
      action={
        <UiSwitch
          checked={mode === 'dark'}
          aria-labelledby={labelId}
          onClick={() => setDesktopColorMode(mode === 'dark' ? 'light' : 'dark')}
        />
      }
    />
  );
}
