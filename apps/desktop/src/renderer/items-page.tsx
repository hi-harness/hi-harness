import { OverlayPresence } from './overlay-presence.js';
import { desktopIdentity } from './account-client.js';
import { companionContextBridge } from './desktop-bridge.js';
import { desktopLanguage, t } from './locale.js';
import { LoadingLabel } from './loading.js';
import { useMemo, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { GoalSummary, Task } from '@hh/contracts';
import { useGoalPages } from './goal-pages.js';
import { client } from './chat-client.js';
import { Drawer, Icon } from './components.js';
import { MessageMarkdown } from './message-markdown.js';
import {
  itemTaskGroups,
  itemTaskGroup,
  matchesTaskFilter,
  taskStatusLabels,
  taskFilters,
  type TaskFilter,
} from './task-status.js';
import { TaskConfirmationPanel } from './task-confirmation.js';
import './items-page.css';

function TaskStatus({ state }: { state: Task['state'] }) {
  return (
    <span className={`task-status-label task-color-${state}`}>
      <i aria-hidden="true" />
      {taskStatusLabels[state]}
    </span>
  );
}

function TodoGroup({
  label,
  count,
  openGoal,
  children,
}: {
  label: string;
  count: number | string;
  openGoal: (() => void) | undefined;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(true);
  const listId = useId();
  return (
    <div className="todo-group">
      <div className="todo-group-title">
        <button
          type="button"
          className="todo-group-toggle"
          aria-label={t('desktop.items.group', {
            action: t(expanded ? 'desktop.items.collapse' : 'desktop.items.expand'),
            group: String(label),
          })}
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded(!expanded)}
        >
          <Icon name="chevron" />
        </button>
        <h3 className="todo-group-label">
          {openGoal ? (
            <button type="button" onClick={openGoal}>
              {label}
            </button>
          ) : (
            label
          )}
        </h3>
        <span className="todo-count">{count}</span>
      </div>
      <div id={listId} hidden={!expanded}>
        {children}
      </div>
    </div>
  );
}

function useItemGroup(
  group: 'open' | 'done' | 'closed',
  filter: TaskFilter,
  version: string | undefined,
  active: boolean,
) {
  const read = useCallback(
    (cursor?: string) => client.allTasks(cursor, 20, filter, group),
    [filter, group],
  );
  return useGoalPages(read, version, active);
}

export function ItemsPage({
  agentName,
  versions,
  goals,
  scopeKey,
  onOpenGoal,
  onCompose,
  active,
}: {
  agentName: string;
  goals: readonly GoalSummary[];
  versions?: { goalsVersion: string; tasksVersion: string } | undefined;
  scopeKey: string;
  onOpenGoal(goalId: string): void;
  onCompose(text: string, goalId: Task['goalId']): void;
  active: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const [filter, setFilter] = useState<TaskFilter>('needs_me');
  const [checkedIds, setCheckedIds] = useState(() => new Set<string>());
  const [expanded, setExpanded] = useState<Record<(typeof itemTaskGroups)[number], boolean>>({
    open: true,
    done: false,
    closed: false,
  });
  const [notice, setNotice] = useState('');
  const [savingIds, setSavingIds] = useState<readonly string[]>([]);
  const save = useRef({ active: false });
  const reading = active && savingIds.length === 0;
  const open = useItemGroup('open', filter, versions?.tasksVersion, reading && expanded.open);
  const done = useItemGroup(
    'done',
    filter,
    versions?.tasksVersion,
    reading && expanded.done && filter !== 'needs_me',
  );
  const closed = useItemGroup(
    'closed',
    filter,
    versions?.tasksVersion,
    reading && expanded.closed && filter !== 'needs_me',
  );
  const pages = { open, done, closed };
  const allItems = useMemo(
    () => [...open.items, ...done.items, ...closed.items],
    [open.items, done.items, closed.items],
  );
  const readCounts = useCallback(() => client.taskCounts(), [scopeKey]);
  const totals = useGoalPages(readCounts, versions?.tasksVersion, active);
  const counts = totals.loading || totals.failed ? undefined : totals.items;
  const [titles, setTitles] = useState<Record<string, string>>({});
  useEffect(() => {
    let live = true;
    if (!active) return;
    const ids = [
      ...new Set(
        allItems
          .map((t) => t.goalId)
          .filter((id): id is string => !!id && !goals.some((g) => g.goalId === id)),
      ),
    ];
    void Promise.allSettled(
      ids.map(async (id) => [id, (await client.goal(id)).title] as const),
    ).then((results) => {
      if (live)
        setTitles(
          Object.fromEntries(results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))),
        );
    });
    return () => {
      live = false;
    };
  }, [allItems, goals, versions?.goalsVersion, active]);
  const filteredItems = allItems.filter((item) => matchesTaskFilter(item, filter));

  useEffect(() => {
    setSelectedId(undefined);
    setCheckedIds(new Set());
    setNotice('');
  }, [scopeKey, active]);

  const actionable = filteredItems.filter(
    (item) => item.worker === 'human' && (item.state === 'open' || item.state === 'in_progress'),
  );
  const checked = actionable.filter((item) => checkedIds.has(item.taskId));
  const [selectedDetail, setSelectedDetail] = useState<Task>();
  useEffect(() => {
    if (!active || !selectedId) return;
    let live = true;
    void client
      .task(selectedId)
      .then((task) => {
        if (live) setSelectedDetail(task);
      })
      .catch((error) => {
        if (live && /not_found|404/.test(String(error))) setSelectedId(undefined);
      });
    return () => {
      live = false;
    };
  }, [selectedId, active, versions?.tasksVersion]);
  const row = allItems.find((item) => item.taskId === selectedId);
  const selected =
    selectedDetail &&
    selectedDetail.taskId === selectedId &&
    (!row || selectedDetail.revision >= row.revision)
      ? selectedDetail
      : row;
  const visibleTask = active ? selected?.taskId : undefined;
  useEffect(() => {
    if (!visibleTask) return;
    const native = companionContextBridge();
    const identity = desktopIdentity();
    const report = (taskId: string | null) =>
      void native
        ?.postMessage({ method: 'companionTaskContext', identity, taskId })
        .catch(() => {});
    report(visibleTask);
    return () => report(null);
  }, [visibleTask, scopeKey]);
  const disableChanges = savingIds.length > 0;
  function reload() {
    Object.values(pages).forEach((page) => page.reload());
    totals.reload();
  }
  async function changeState(
    entries: readonly Task[],
    state: Exclude<Task['state'], 'awaiting_confirmation'>,
  ) {
    if (!entries.length || save.current.active) return;
    save.current = { active: true };
    setSavingIds(entries.map((item) => item.taskId));
    setNotice('');
    const updated = new Map<string, Task>();
    let failed = 0;
    let notificationPending = false;
    for (const item of entries) {
      try {
        const result = await client.setTaskState(item.taskId, state, item.revision);
        updated.set(item.taskId, result);
        if (result.notificationUnconfirmed?.length || result.notificationWarnings?.length)
          notificationPending = true;
      } catch {
        failed += 1;
      }
    }
    for (const page of Object.values(pages))
      page.setItems((current) => current.map((item) => updated.get(item.taskId) ?? item));
    setCheckedIds((current) => new Set([...current].filter((id) => !updated.has(id))));
    if (notificationPending) setNotice(t('desktop.items.notifyFailed'));
    if (failed) setNotice(t('desktop.items.statusUnconfirmed', { count: String(failed) }));
    save.current = { active: false };
    setSavingIds([]);
    reload();
  }
  function compose(item: Task) {
    onCompose(
      [
        '请协助处理下面这条任务，仍由我负责完成。',
        '任务：' + item.title,
        '任务编号：' + item.taskId,
        ...(item.goalId ? ['目标编号：' + item.goalId] : []),
        item.description,
        ...item.doneWhen.map((condition) => '- ' + condition),
      ].join('\n'),
      item.goalId,
    );
  }
  function groups(entries: readonly (Task & { groupCount?: number })[], partial: boolean) {
    const byGoal = new Map<string | null, (Task & { groupCount?: number })[]>();
    for (const item of entries) {
      const group = byGoal.get(item.goalId);
      if (group) group.push(item);
      else byGoal.set(item.goalId, [item]);
    }
    return Array.from(byGoal, ([goalId, group]) => {
      const goal = goals.find((entry) => entry.goalId === goalId);
      return (
        <TodoGroup
          key={goalId ?? 'standalone'}
          label={
            goal?.title ??
            (goalId ? titles[goalId] : undefined) ??
            (goalId === null ? t('desktop.items.standalone') : t('desktop.task.linkedGoal'))
          }
          count={group[0]?.groupCount ?? (partial ? group.length + '+' : group.length)}
          openGoal={goalId ? () => onOpenGoal(goalId) : undefined}
        >
          <ul className="item-list">
            {group.map((item) => {
              const canComplete =
                item.worker === 'human' && (item.state === 'open' || item.state === 'in_progress');
              return (
                <li className="item-row" key={item.taskId}>
                  {canComplete && (
                    <label className="item-selection-control">
                      <input
                        type="checkbox"
                        className="item-checkbox"
                        aria-label={t('desktop.items.select') + item.title}
                        checked={checkedIds.has(item.taskId)}
                        disabled={disableChanges}
                        onChange={(event) => {
                          const checked = event.currentTarget.checked;
                          setCheckedIds((current) => {
                            const next = new Set(current);
                            if (checked) next.add(item.taskId);
                            else next.delete(item.taskId);
                            return next;
                          });
                        }}
                      />
                    </label>
                  )}
                  <button
                    type="button"
                    className="item-open"
                    aria-haspopup="dialog"
                    aria-label={item.title}
                    aria-describedby={`item-meta-${item.taskId}`}
                    onClick={(event) => {
                      event.currentTarget.focus({ preventScroll: true });
                      setSelectedId(item.taskId);
                    }}
                  >
                    <span className="item-copy">
                      <span className="item-title">{item.title}</span>
                      <span className="item-meta" id={`item-meta-${item.taskId}`}>
                        <TaskStatus state={item.state} />
                        <span>
                          {item.worker === 'agent'
                            ? t('desktop.task.assistant')
                            : t('desktop.task.mine')}
                        </span>
                      </span>
                    </span>
                    <Icon name="chevron" />
                  </button>
                </li>
              );
            })}
          </ul>
        </TodoGroup>
      );
    });
  }
  function loadAtBoundary(pane: HTMLDivElement) {
    const viewport = pane.getBoundingClientRect();
    for (const state of itemTaskGroups) {
      const page = pages[state];
      if (!page.cursor || page.failed || !expanded[state]) continue;
      const section = pane.querySelector<HTMLDetailsElement>(`details.task-state-${state}[open]`);
      if (!section?.querySelector('.todo-group-toggle[aria-expanded="true"]')) continue;
      const bottom = section.getBoundingClientRect().bottom;
      if (bottom > viewport.top && bottom <= viewport.bottom + 1) void page.more();
    }
  }
  if (!active) return null;
  return (
    <div className="items-pane items-todo">
      <header className="items-task-header">
        <div className="panel-scope-tabs" role="group" aria-label={t('desktop.items.quickFilters')}>
          {taskFilters.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={filter === option.id}
              onFocus={({ currentTarget }) => {
                if (currentTarget.matches(':focus-visible'))
                  currentTarget.scrollIntoView({ block: 'nearest', inline: 'center' });
              }}
              onClick={() => {
                setFilter(option.id);
                setCheckedIds(new Set());
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
      </header>
      {(checked.length > 0 || disableChanges) && (
        <div className="items-selection items-selection-bar">
          <span className="todo-count" role="status">
            {disableChanges ? (
              <LoadingLabel>{t('desktop.items.updating')}</LoadingLabel>
            ) : (
              t('desktop.items.selected', { count: String(checked.length) })
            )}
          </span>
          {checked.length > 0 && (
            <button
              className="pill primary"
              disabled={disableChanges}
              onClick={() => void changeState(checked, 'done')}
            >
              {t('desktop.items.completeSelected')}
            </button>
          )}
        </div>
      )}
      <div
        className="items-pane-body"
        tabIndex={0}
        onScroll={(event) => {
          if (event.currentTarget.scrollTop > 0) loadAtBoundary(event.currentTarget);
        }}
        onWheel={(event) => {
          const pane = event.currentTarget;
          if (event.deltaY > 0 && pane.scrollHeight <= pane.clientHeight) loadAtBoundary(pane);
        }}
        onKeyDown={(event) => {
          const pane = event.currentTarget;
          if (
            event.target === pane &&
            ['End', 'PageDown', 'ArrowDown'].includes(event.key) &&
            pane.scrollHeight <= pane.clientHeight
          )
            loadAtBoundary(pane);
        }}
      >
        {notice && (
          <p className="items-empty" role="status">
            {notice}
          </p>
        )}
        {itemTaskGroups
          .filter((state) => filter !== 'needs_me' || state === 'open')
          .map((state) => {
            const tasks = pages[state];
            const entries = tasks.items
              .filter((item) => matchesTaskFilter(item, filter))
              .filter((item) => itemTaskGroup(item.state) === state)
              .sort(
                (a, b) =>
                  Number(b.state === 'awaiting_confirmation') -
                  Number(a.state === 'awaiting_confirmation'),
              );
            return (
              <details
                className={`items-group task-state-group task-state-${state}`}
                key={state}
                open={expanded[state]}
                onToggle={(event) => {
                  const open = event.currentTarget.open;
                  setExpanded((current) => ({ ...current, [state]: open }));
                }}
              >
                <summary>
                  <Icon name="chevron" />
                  {taskStatusLabels[state]}
                  {counts && (
                    <span className="task-group-count">
                      {counts
                        .filter(
                          (row) =>
                            matchesTaskFilter(row, filter) && itemTaskGroup(row.state) === state,
                        )
                        .reduce((n, row) => n + row.count, 0)}
                    </span>
                  )}
                </summary>
                {expanded[state] && (
                  <>
                    {tasks.loading && (
                      <p className="items-empty" role="status">
                        <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
                      </p>
                    )}
                    {tasks.failed && (
                      <div className="items-error" role="alert">
                        {t('desktop.items.loadError')}
                        <button className="pill" onClick={() => tasks.reload()}>
                          {t('desktop.items.reload')}
                        </button>
                      </div>
                    )}
                    {entries.length > 0
                      ? groups(entries, !!tasks.cursor)
                      : !tasks.loading &&
                        !tasks.failed && <p className="items-empty">{t('desktop.task.empty')}</p>}
                  </>
                )}
              </details>
            );
          })}
      </div>
      <OverlayPresence>
        {selected && (
          <Drawer
            title={t('desktop.items.details')}
            className="prd-dialog item-dialog"
            onClose={() => setSelectedId(undefined)}
          >
            <div className="item-detail-heading">
              <h2>{selected.title}</h2>
              {(selected.dueAt ?? selected.checkAt) && (
                <span className="item-deadline">
                  {selected.dueAt ? t('desktop.items.due') : t('desktop.items.reminder')}{' '}
                  {new Date(selected.dueAt ?? selected.checkAt!).toLocaleString(desktopLanguage(), {
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                  })}
                </span>
              )}
            </div>
            <p className="item-meta">
              <TaskStatus state={selected.state} />
              <span>
                {selected.worker === 'agent'
                  ? t('desktop.items.assistantDelivery')
                  : t('desktop.task.mine')}
              </span>
            </p>
            <div className="item-detail-origin">
              <span>{t('desktop.items.belongsTo')}</span>
              {selected.goalId ? (
                <button
                  className="item-link"
                  onClick={() => {
                    setSelectedId(undefined);
                    onOpenGoal(selected.goalId!);
                  }}
                >
                  {goals.find((goal) => goal.goalId === selected.goalId)?.title ??
                    titles[selected.goalId] ??
                    t('desktop.task.linkedGoal')}
                </button>
              ) : (
                <span>{t('desktop.items.standalone')}</span>
              )}
            </div>
            {selected.state === 'awaiting_confirmation' && (
              <TaskConfirmationPanel
                key={selected.confirmation?.confirmationId}
                task={selected}
                onResolved={(message) => {
                  setNotice(message);
                  setSelectedId(undefined);
                  reload();
                }}
              />
            )}
            {selected.description && <MessageMarkdown text={selected.description} />}
            {selected.doneWhen.length > 0 && (
              <>
                <h3>{t('desktop.task.criteria')}</h3>
                <ul className="item-conditions">
                  {selected.doneWhen.map((condition, index) => (
                    <li key={index}>{condition}</li>
                  ))}
                </ul>
              </>
            )}
            {selected.blockedBy.length > 0 && (
              <p className="item-meta">{t('desktop.items.waitingDependencies')}</p>
            )}
            {(selected.state === 'open' || selected.state === 'in_progress') && (
              <div className="detail-actions item-actions">
                <button
                  className="item-link item-ignore"
                  disabled={disableChanges}
                  onClick={() => void changeState([selected], 'closed')}
                >
                  {t('desktop.items.closeTask')}
                </button>
                {selected.worker === 'human' && (
                  <>
                    <button
                      className="pill"
                      disabled={disableChanges}
                      onClick={() => void changeState([selected], 'done')}
                    >
                      {t('desktop.items.complete')}
                    </button>
                    <button className="pill primary" onClick={() => compose(selected)}>
                      {t('desktop.items.askForHelp', { name: agentName })}
                    </button>
                  </>
                )}
              </div>
            )}
            {selected.state === 'closed' && (
              <div className="detail-actions">
                <button
                  className="pill"
                  disabled={disableChanges}
                  onClick={() => void changeState([selected], 'open')}
                >
                  {t('desktop.items.reopen')}
                </button>
              </div>
            )}
          </Drawer>
        )}
      </OverlayPresence>
    </div>
  );
}
