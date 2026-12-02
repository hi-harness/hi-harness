import type { ReactNode } from 'react';
import { Icon } from './components.js';

export function SettingsListRow({
  name,
  logo,
  description,
  status,
  ready,
  current = false,
  action,
  onOpen,
}: {
  name: ReactNode;
  logo: string;
  description: string;
  status: ReactNode;
  ready: boolean;
  current?: boolean;
  action?: ReactNode;
  onOpen(): void;
}) {
  return (
    <div className="settings-list-entry">
      <button type="button" className="settings-list-row" aria-haspopup="dialog" onClick={onOpen}>
        <span className="channel-logo">
          {logo ? <img src={logo} alt="" /> : <Icon name="apps" />}
        </span>
        <span className="settings-list-copy">
          <strong>{name}</strong>
          <small>{description}</small>
        </span>
        {!action && (
          <span className={'settings-list-status' + (current ? ' current' : ready ? ' ready' : '')}>
            {status}
          </span>
        )}
      </button>
      {action}
      <Icon name="chevron" />
    </div>
  );
}
