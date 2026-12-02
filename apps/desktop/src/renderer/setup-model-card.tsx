import { Icon } from './components.js';
import { desktopLanguage } from './locale.js';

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
  const en = desktopLanguage() === 'en';
  return (
    <button
      type="button"
      className="setup-suite setup-model-card"
      aria-haspopup="dialog"
      onClick={onClick}
    >
      <strong>{title}</strong>
      <span className="setup-card-actions">
        <span>{en ? 'Configure' : '配置'}</span>
        <SetupModelCheck ready={ready} />
      </span>
      <span className="setup-model-caption">
        {[provider, model].filter(Boolean).join(' · ') || (en ? 'Not configured' : '未配置')}
      </span>
      {description && <span className="setup-model-description">{description}</span>}
    </button>
  );
}

export function SetupModelCheck({ ready }: { ready: boolean }) {
  const en = desktopLanguage() === 'en';
  const state = ready ? (en ? 'Ready' : '已就绪') : en ? 'Not ready' : '未就绪';
  return (
    <span className="setup-model-check" data-ready={ready} aria-label={state} title={state}>
      {ready ? <Icon name="check" /> : '!'}
    </span>
  );
}
