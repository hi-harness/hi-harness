import type { ReactNode } from 'react';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';

export function ConnectionDialog({
  title,
  onClose,
  children,
  className = '',
  actions,
}: {
  title: string;
  onClose(): void;
  children: ReactNode;
  className?: string;
  actions?: ReactNode;
}) {
  return (
    <SettingsFormDialog
      title={title}
      onClose={onClose}
      className={`connector-dialog ${className}`}
      headerActions={actions}
    >
      <div className="detail-panel">{children}</div>
    </SettingsFormDialog>
  );
}
