import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { t } from '../../i18n/locale.js';
import { GoalHeading, type GoalHeadingProps } from './goal-heading.js';
import './goal-workspace.css';

export interface GoalConversation {
  heading: Pick<GoalHeadingProps, 'actions' | 'onBack' | 'fromItems'>;
  active: boolean;
  onChange(active: boolean): void;
  onCompose(text: string): void;
  view(): ReactNode;
}

export function GoalWorkspace({
  conversation,
  heading,
  tasks,
  rules,
  taskCount,
  ruleCount,
  activity,
  activityCount,
}: {
  conversation: GoalConversation;
  heading: GoalHeadingProps;
  tasks: ReactNode | ((visible: boolean) => ReactNode);
  rules: ReactNode;
  taskCount: string;
  ruleCount: number;
  activity: (showTasks: () => void) => ReactNode;
  activityCount: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const single = narrow || collapsed || activityOpen;
  const prefix = useId();
  const tabs = [
    'tasks',
    'conversation',
    'rules',
    ...(single ? (['activity'] as const) : []),
  ] as const;
  const tab = conversation.active
    ? 'conversation'
    : single && activityOpen
      ? 'activity'
      : rulesOpen
        ? 'rules'
        : 'tasks';
  const names = {
    tasks: (
      <>
        {t('settings.App.tasks')}
        {taskCount && <small>{taskCount}</small>}
      </>
    ),
    conversation: t('desktop.goal.conversation'),
    rules: (
      <>
        {t('desktop.goal.trackingRules')} {ruleCount > 0 && <small>{ruleCount}</small>}
      </>
    ),
    activity: (
      <>
        {t('settings.App.progress')}
        {activityCount && <small>{activityCount}</small>}
      </>
    ),
  };
  function select(id: (typeof tabs)[number]) {
    setActivityOpen(id === 'activity');
    setRulesOpen(id === 'rules');
    conversation.onChange(id === 'conversation');
  }
  useLayoutEffect(() => {
    if (activityOpen && !narrow) setCollapsed(true);
  }, [activityOpen, narrow]);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const compact = entry.contentRect.width <= 820;
      setNarrow(compact);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const timeline = (
    <section className="goal-activity" aria-label={t('settings.App.progress')}>
      {activity(() => select('tasks'))}
    </section>
  );
  return (
    <>
      <GoalHeading {...heading} />
      <div className="goal-workspace" ref={root} data-split={!single || undefined}>
        <div className="goal-work">
          <div className="goal-tab-line">
            <div role="tablist" aria-label={t('desktop.goal.title')} className="goal-tabs">
              {tabs.map((id, index) => (
                <button
                  key={id}
                  id={prefix + id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  aria-controls={prefix + id + '-panel'}
                  tabIndex={tab === id ? 0 : -1}
                  onClick={() => select(id)}
                  onKeyDown={(event) => {
                    const delta =
                      event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                    if (!delta && event.key !== 'Home' && event.key !== 'End') return;
                    event.preventDefault();
                    const target =
                      tabs[
                        event.key === 'Home'
                          ? 0
                          : event.key === 'End'
                            ? tabs.length - 1
                            : (index + delta + tabs.length) % tabs.length
                      ]!;
                    select(target);
                    document.getElementById(prefix + target)?.focus();
                  }}
                >
                  {names[id]}
                </button>
              ))}
            </div>
          </div>
          <div
            role="tabpanel"
            tabIndex={0}
            id={prefix + 'tasks-panel'}
            aria-labelledby={prefix + 'tasks'}
            className="goal-task-panel"
            hidden={tab !== 'tasks'}
          >
            {typeof tasks === 'function' ? tasks(tab === 'tasks') : tasks}
          </div>
          <div
            role="tabpanel"
            tabIndex={0}
            id={prefix + 'rules-panel'}
            aria-labelledby={prefix + 'rules'}
            className="goal-task-panel"
            hidden={tab !== 'rules'}
          >
            {rules}
          </div>
          {single && (
            <div
              role="tabpanel"
              tabIndex={0}
              id={prefix + 'activity-panel'}
              aria-labelledby={prefix + 'activity'}
              className="goal-task-panel"
              hidden={tab !== 'activity'}
            >
              {timeline}
            </div>
          )}
          <div
            id={prefix + 'conversation-panel'}
            role={conversation.active ? 'tabpanel' : undefined}
            aria-labelledby={conversation.active ? prefix + 'conversation' : undefined}
            className="goal-conversation"
            data-docked={!conversation.active || undefined}
          >
            {conversation.view()}
          </div>
        </div>
        {!narrow && (
          <>
            <button
              type="button"
              className="icon-button goal-toggle-activity"
              aria-label={t(collapsed ? 'desktop.goal.showActivity' : 'desktop.goal.hideActivity')}
              data-ui-tooltip={t(
                collapsed ? 'desktop.goal.showActivity' : 'desktop.goal.hideActivity',
              )}
              aria-expanded={!collapsed}
              onClick={() => {
                setActivityOpen(false);
                setCollapsed(!collapsed);
              }}
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 20 20"
                aria-hidden="true"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="2" y="3" width="16" height="14" rx="3" />
                <path d="M12.5 3.5v13" />
                <path d={collapsed ? 'M8.5 8l-2 2 2 2' : 'M6.5 8l2 2-2 2'} />
              </svg>
            </button>
            {!single && timeline}
          </>
        )}
      </div>
    </>
  );
}
