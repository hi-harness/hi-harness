import { useId, type ReactNode } from 'react';
import './settings-form-row.css';

export function SettingsFormLabel({
  as: Label = 'span',
  id,
  className = '',
  children,
}: {
  as?: 'span' | 'h3' | 'strong';
  id?: string | undefined;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Label id={id} className={`settings-form-label ${className}`}>
      {children}
    </Label>
  );
}

export function SettingsFormCopy({
  label,
  description,
  className = '',
  labelId,
  heading = false,
}: {
  label: ReactNode;
  description?: ReactNode;
  className?: string;
  labelId?: string;
  heading?: boolean;
}) {
  const Copy = heading ? 'div' : 'span';
  return (
    <Copy className={`settings-form-copy ${className}`}>
      <SettingsFormLabel as={heading ? 'h3' : 'span'} id={labelId}>
        {label}
      </SettingsFormLabel>
      {description && <small className="settings-form-description">{description}</small>}
    </Copy>
  );
}

export function SettingsFormRow({
  label,
  description,
  action,
  children,
  className = '',
  labelId,
}: {
  label: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  className?: string;
  labelId?: string;
}) {
  const fallbackId = useId();
  const headingId = labelId ?? fallbackId;
  return (
    <section className={`settings-form-row ${className}`} aria-labelledby={headingId}>
      <div className="settings-form-row-heading">
        <SettingsFormCopy label={label} labelId={headingId} heading description={description} />
        {action && <div className="settings-form-row-action">{action}</div>}
      </div>
      {children && <div className="settings-form-row-content">{children}</div>}
    </section>
  );
}

export function SettingsFormGroup({
  className = '',
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return <div className={`settings-form-group ${className}`}>{children}</div>;
}
