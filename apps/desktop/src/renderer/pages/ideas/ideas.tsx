import { FeedbackToast } from '../../ui/result-toast.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { t, desktopLanguage } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { IdeaView, JsonValue } from '@hh/contracts';
import { CreateGoalDialog } from '../goals/goal-page.js';
import { client } from '../../host/chat-client.js';
import { Drawer, Icon, IconButton, type IconName } from '../../ui/components.js';
import { TopicIcon, isTopicIconKind } from '../../ui/topic-icon.js';
import '../chat/followups.css';

// 优化既有点子图标的展示语义，沿用已发布的插件图标字段。
const ideaIcons: Readonly<Partial<Record<string, IconName>>> = {
  'approvals:shield': 'file-check',
  'todos:check': 'checklist',
  'inspection:clock': 'binoculars',
};

function localizedIdea(idea: IdeaView) {
  const locale = desktopLanguage();
  const translation = locale !== idea.defaultLocale ? idea.translations?.[locale] : undefined;
  return {
    title: translation?.title?.trim() || idea.copy.title,
    description: translation?.description?.trim() || idea.copy.description,
    starterTitle: translation?.starterTitle?.trim() || idea.copy.starterTitle,
    includes:
      translation?.includes?.length &&
      translation.includes.every(([title, description]) => title.trim() && description.trim())
        ? translation.includes
        : (idea.copy.includes ?? []),
    how: translation?.how?.trim() || idea.copy.how,
  };
}
export function IdeaChoice({
  idea,
  placement,
  onChoose,
}: {
  idea: IdeaView;
  placement: 'ideas' | 'inspiration' | 'starters';
  onChoose(): void;
}) {
  const copy = localizedIdea(idea);
  const starter = placement === 'starters';
  const inspiration = placement === 'inspiration';
  const topic = idea.pluginId === 'hh-ideas' && isTopicIconKind(idea.id) ? idea.id : undefined;
  return (
    <button
      type="button"
      className={inspiration ? 'idea-row' : 'idea-row tab-card'}
      aria-haspopup="dialog"
      onClick={onChoose}
    >
      {topic ? (
        <TopicIcon kind={topic} size={inspiration ? 'menu' : 'card'} />
      ) : (
        <span className="idea-icon" aria-hidden="true">
          <span className="topic-icon-visual">
            <Icon name={ideaIcons[`${idea.id}:${idea.icon}`] ?? idea.icon} />
          </span>
        </span>
      )}
      <span className="idea-copy">
        <strong>{starter ? (copy.starterTitle ?? copy.title) : copy.title}</strong>
        <span>{copy.description}</span>
      </span>
      {placement === 'ideas' && (
        <span className="idea-choice-action" aria-hidden="true">
          <Icon name="plus" />
        </span>
      )}
    </button>
  );
}
export function IdeaDialog({
  idea,
  onClose,
  onCompose,
}: {
  idea: IdeaView;
  onClose(): void;
  onCompose(text: string): void;
}) {
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState('');
  const preparation = useRef(0);
  useEffect(
    () => () => {
      preparation.current++;
    },
    [],
  );
  const requestId = useRef(crypto.randomUUID());
  async function start(selection: JsonValue = {}) {
    if (preparing) return;
    const request = ++preparation.current;
    setPreparing(true);
    setError('');
    try {
      const result = await client.startIdea(idea, requestId.current, selection);
      if (!('draft' in result)) throw new Error('Expected editable draft');
      if (request !== preparation.current) return;
      onCompose(result.draft);
    } catch {
      if (request === preparation.current) setError(t('desktop.ideas.draftUnavailable'));
    } finally {
      if (request === preparation.current) setPreparing(false);
    }
  }
  const { title, description, includes, how } = localizedIdea(idea);
  if (idea.form === 'goal')
    return (
      <CreateGoalDialog
        onClose={onClose}
        preparing={preparing}
        error={error}
        onCompose={(title, description) => void start({ title, description })}
      />
    );
  return (
    <Drawer
      title={title}
      className="prd-dialog idea-detail-dialog"
      onClose={onClose}
      focusTitleOnOpen
    >
      <p className="idea-detail-intro">{description}</p>
      {includes.length > 0 && <h3>{t('desktop.ideas.includes')}</h3>}
      <ul className="idea-detail-includes">
        {includes.map(([title, description], index) => (
          <li key={title}>
            <span className="idea-detail-icon">
              <Icon name={index === 0 ? 'file' : 'clock'} />
            </span>
            <div>
              <strong>{title}</strong>
              <p>{description}</p>
            </div>
          </li>
        ))}
      </ul>
      {how && <h3>{t('desktop.ideas.how')}</h3>}
      <p className="idea-detail-how">{how}</p>
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      <footer className="idea-detail-actions">
        <button
          type="button"
          className="pill primary"
          disabled={preparing}
          onClick={() => void start()}
        >
          {preparing ? (
            <LoadingLabel>{t('desktop.ideas.preparingDraft')}</LoadingLabel>
          ) : (
            t('desktop.goal.reviewInMainChat')
          )}
        </button>
      </footer>
    </Drawer>
  );
}

export function IdeasPanel({ children }: { children: ReactNode }) {
  return (
    <section className="page card-tab">
      <div className="card-tab-surface">
        <header className="card-tab-header">
          <h1>{t('desktop.ideas.title')}</h1>
          <p>{t('desktop.ideas.guidance')}</p>
        </header>
        <div className="card-tab-grid idea-card-grid">{children}</div>
      </div>
    </section>
  );
}

export function InspirationMenu({ choices }: { choices: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismissOutside, true);
    return () => document.removeEventListener('pointerdown', dismissOutside, true);
  }, [open]);

  return (
    <div
      ref={menu}
      className="composer-inspiration"
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }}
    >
      <IconButton
        ref={trigger}
        className="inspiration-trigger"
        icon="plus"
        label={t('desktop.ideas.inspiration')}
        aria-expanded={open}
        aria-controls="main-chat-inspiration"
        onClick={() => setOpen(!open)}
      />
      <OverlayPresence>
        {open && (
          <div className="inspiration-popover" id="main-chat-inspiration" data-overlay-surface>
            <div className="idea-list">
              {choices(() => {
                setOpen(false);
                trigger.current?.focus();
              })}
            </div>
          </div>
        )}
      </OverlayPresence>
    </div>
  );
}
