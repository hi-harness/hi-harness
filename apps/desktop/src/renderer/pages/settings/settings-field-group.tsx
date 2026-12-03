import { useId, type ReactNode } from 'react';
import { SettingsFormLabel } from './settings-form-row.js';
import './settings-group-layout.css';

export function SettingsFieldGroup({
  title,
  description,
  cardClassName = '',
  headingInside = false,
  actions,
  children,
}: {
  title: string;
  description?: string;
  cardClassName?: string;
  headingInside?: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const titleId = useId();
  const actionGroup = actions && <div className="settings-field-group-actions">{actions}</div>;
  const heading = (
    <header className="settings-field-group-heading">
      <div className="settings-field-group-heading-copy">
        {headingInside ? (
          <SettingsFormLabel as="h3" id={titleId}>
            {title}
          </SettingsFormLabel>
        ) : (
          <h3 id={titleId}>{title}</h3>
        )}
        {description && <p>{description}</p>}
      </div>
      {headingInside && actionGroup}
    </header>
  );

  return (
    <section className="settings-field-group" aria-labelledby={titleId}>
      {!headingInside && heading}
      <div
        className={`settings-group settings-field-group-card ${cardClassName}`}
        data-heading-inside={headingInside || undefined}
      >
        {headingInside ? heading : actionGroup}
        {children}
      </div>
    </section>
  );
}
