import type { ReactNode } from 'react';
import { Icon } from '../../ui/components.js';
import { SettingsFormCopy } from './settings-form-row.js';

export function SettingsListRow({
  name,
  logo,
  description,
  status,
  ready,
  current = false,
  hideChevron = false,
  action,
  onOpen,
}: {
  name: ReactNode;
  logo: string | null;
  description: string;
  status: ReactNode;
  ready: boolean;
  current?: boolean;
  hideChevron?: boolean;
  action?: ReactNode;
  onOpen(): void;
}) {
  return (
    <div className="settings-list-entry">
      <button type="button" className="settings-list-row" aria-haspopup="dialog" onClick={onOpen}>
        {logo !== null && (
          <span className="channel-logo">
            {logo ? <img src={logo} alt="" /> : <Icon name="apps" />}
          </span>
        )}
        <SettingsFormCopy label={name} description={description} className="settings-list-copy" />
        {!action && (
          <span className={'settings-list-status' + (current ? ' current' : ready ? ' ready' : '')}>
            {status}
          </span>
        )}
      </button>
      {action}
      {!hideChevron && <Icon name="chevron" />}
    </div>
  );
}
