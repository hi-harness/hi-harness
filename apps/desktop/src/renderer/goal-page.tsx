import { t } from './locale.js';
import { LoadingLabel } from './loading.js';
import { useId, useState, type ReactNode } from 'react';
import type { GoalSummary } from '@hh/contracts';
import { Drawer, Icon, IconButton, PageEmptyPrompt } from './components.js';
import './goal-page.css';

export const goalStatus = {
  active: t('desktop.task.inProgress'),
  paused: t('desktop.task.paused'),
  achieved: t('desktop.task.completed'),
  cancelled: t('desktop.goal.ended'),
};

export function GoalActions({
  goal,
  busy,
  onOpenChat,
  onEdit,
  onManage,
  onToggle,
  onEnd,
}: {
  goal: GoalSummary;
  busy: boolean;
  onOpenChat(): void;
  onEdit(): void;
  onManage?: () => void;
  onToggle(): void;
  onEnd(): void;
}) {
  const [open, setOpen] = useState(false);
  const actionsId = useId();
  const canEdit = goal.state === 'active' || goal.state === 'paused';
  return (
    <div
      className="goal-actions"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        event.currentTarget.querySelector('button')?.focus();
      }}
    >
      <button
        type="button"
        className="icon-button goal-more"
        aria-label={t('desktop.goal.options', { goal: String(goal.title) })}
        aria-expanded={open}
        aria-controls={actionsId}
        onClick={() => setOpen(!open)}
      >
        ⋯
      </button>
      <div className="goal-action-list" id={actionsId} hidden={!open}>
        <button type="button" onClick={onOpenChat}>
          {t('desktop.goal.openConversation')}
        </button>
        {onManage && (
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onManage();
            }}
          >
            {t('desktop.goal.details')}
          </button>
        )}
        {canEdit && (
          <>
            <button type="button" onClick={onEdit}>
              {t('desktop.goal.edit')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                onToggle();
              }}
            >
              {goal.state === 'paused' ? t('desktop.goal.resume') : t('desktop.goal.pause')}
            </button>
            <button
              type="button"
              className="goal-danger"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                onEnd();
              }}
            >
              {t('desktop.goal.end')}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export function GoalPage({
  goals,
  loaded,
  error,
  onCreate,
  onOpen,
  actions,
  onIdeas,
  starters,
  onMore,
}: {
  goals: readonly GoalSummary[];
  loaded: boolean;
  error: string;
  onCreate?: (() => void) | undefined;
  onOpen(goalId: string): void;
  actions(goal: GoalSummary): ReactNode;
  onIdeas?: () => void;
  starters?: ReactNode;
  onMore?: (() => void) | undefined;
}) {
  const current = goals.filter((goal) => goal.state === 'active' || goal.state === 'paused');
  const ended = goals.filter((goal) => goal.state === 'achieved' || goal.state === 'cancelled');
  function rows(items: readonly GoalSummary[]) {
    return (
      <ul className="goal-page-list">
        {items.map((goal) => (
          <li className="goal-page-item" key={goal.goalId}>
            <button className="goal-page-row" onClick={() => onOpen(goal.goalId)}>
              <span className={`goal-page-icon ${goal.state}`}>
                <Icon name="goals" />
              </span>
              <span className="goal-page-copy">
                <strong>{goal.title}</strong>
                <span>{goal.description}</span>
              </span>
              {goal.state !== 'active' && <small>{goalStatus[goal.state]}</small>}
            </button>
            {actions(goal)}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <section className="page goal-page">
      <div className="goal-page-content">
        <header className="goal-page-heading">
          <h1>{t('desktop.goal.title')}</h1>
          <IconButton
            label={t('desktop.goal.new')}
            icon="plus"
            disabled={!onCreate}
            onClick={() => onCreate?.()}
          />
        </header>
        {error && (
          <p className="runtime-error" role="alert">
            {error}
          </p>
        )}
        {!loaded && !error && (
          <p role="status">
            <LoadingLabel>{t('desktop.goal.loading')}</LoadingLabel>
          </p>
        )}
        <section className="goal-page-section" aria-label={t('desktop.goal.title')}>
          {rows(current)}
          {loaded && !current.length && (
            <PageEmptyPrompt
              message={t('desktop.goal.empty')}
              action={t(onIdeas ? 'desktop.goal.browseIdeas' : 'desktop.goal.create')}
              onAction={onIdeas ?? onCreate}
            />
          )}
        </section>
        {ended.length > 0 && (
          <details className="goal-page-section goal-page-group">
            <summary>
              {t('desktop.goal.ended')}
              <span>
                {ended.length}
                {onMore ? '+' : ''}
              </span>
            </summary>
            {rows(ended)}
          </details>
        )}
        {onMore && (
          <button className="pill" onClick={onMore}>
            {t('settings.refinement.loadMore')}
          </button>
        )}
        {starters && (
          <section className="goal-starters" aria-label={t('desktop.goal.create')}>
            <h2>{t('desktop.goal.create')}</h2>
            <div className="idea-list">{starters}</div>
          </section>
        )}
      </div>
    </section>
  );
}

export function CreateGoalDialog({
  onClose,
  preparing,
  error,
  onCompose,
}: {
  onClose(): void;
  preparing: boolean;
  error: string;
  onCompose(title: string, description: string): void;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  return (
    <Drawer
      title={t('desktop.goal.create')}
      className="prd-dialog goal-form-dialog"
      onClose={onClose}
    >
      <form
        className="goal-create-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (title.trim() && description.trim()) onCompose(title.trim(), description.trim());
        }}
      >
        <label>
          {t('desktop.goal.outcome')}
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={100}
            required
          />
        </label>
        <label>
          {t('desktop.goal.assistance')}
          <textarea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            maxLength={1600}
            required
            rows={4}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <footer>
          <button
            type="submit"
            className="pill primary"
            disabled={preparing || !title.trim() || !description.trim()}
          >
            {t('desktop.goal.reviewInMainChat')}
          </button>
        </footer>
      </form>
    </Drawer>
  );
}
