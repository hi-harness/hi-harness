import { Icon } from '../../ui/components.js';
import { t } from '../../i18n/locale.js';

export function SetupModelCard({
  title,
  provider,
  model,
  description,
  ready,
  onClick,
}: {
  title: string;
  provider?: string | undefined;
  model?: string | undefined;
  description?: string;
  ready: boolean;
  onClick(): void;
}) {
  return (
    <button
      type="button"
      className="setup-suite setup-model-card"
      aria-haspopup="dialog"
      onClick={onClick}
    >
      <strong>{title}</strong>
      <span className="setup-card-actions">
        <span>{t('settings.decisionSettings.configure')}</span>
        <SetupModelCheck ready={ready} />
      </span>
      <span className="setup-model-caption">
        {[provider, model].filter(Boolean).join(' · ') ||
          t('settings.decisionSettings.unconfigured')}
      </span>
      {description && <span className="setup-model-description">{description}</span>}
    </button>
  );
}

export function SetupModelCheck({ ready }: { ready: boolean }) {
  const state = ready ? t('settings.onboarding.ready') : t('settings.onboarding.notReady');
  return (
    <span className="setup-model-check" data-ready={ready} aria-label={state} title={state}>
      {ready ? <Icon name="check" /> : '!'}
    </span>
  );
}
