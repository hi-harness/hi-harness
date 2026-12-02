import { Icon } from './components.js';
import { desktopLanguage } from './locale.js';

export function SetupModelCard({
  title,
  provider,
  model,
  ready,
  onClick,
}: {
  title: string;
  provider?: string | undefined;
  model?: string | undefined;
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
      <SetupModelCheck ready={ready} />
      <span className="setup-model-caption">
        {[provider, model].filter(Boolean).join(' · ') || (en ? 'Not configured' : '未配置')}
      </span>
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
