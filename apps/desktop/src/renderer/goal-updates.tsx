import { OverlayPresence } from './overlay-presence.js';
import { desktopLanguage, t } from './locale.js';
import { LoadingLabel } from './loading.js';
import { useEffect, useRef, useState } from 'react';
import { dataScopeKey, type DataScope, type GoalUpdate } from '@hh/contracts';
import { client } from './chat-client.js';
import { Icon, Drawer } from './components.js';
import { MessageMarkdown } from './message-markdown.js';
import { EvidenceLinks } from './followup-links.js';

function readUpdateIds(key: string): Set<string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(value)) return new Set(value.filter((id) => typeof id === 'string'));
  } catch {
    // A disabled or damaged local store must not block the feed.
  }
  return new Set();
}

/** 按 updateId 去重，按发布时间倒序；updateId 不再携带时间顺序。 */
function mergeUpdates(old: readonly GoalUpdate[], next: readonly GoalUpdate[]) {
  return [...new Map([...old, ...next].map((item) => [item.updateId, item])).values()].sort(
    (a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.updateId.localeCompare(a.updateId),
  );
}

export function useGoalUpdates(scope: DataScope, isOpen: boolean) {
  const key = 'hh:goal-updates-read:v1:' + dataScopeKey(scope);
  const [readIds, setReadIds] = useState(() => readUpdateIds(key));
  const [items, setItems] = useState<GoalUpdate[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  const morePending = useRef(false);
  const loadedOlder = useRef(false);
  useEffect(() => {
    const syncReadIds = (event: StorageEvent) => {
      if (event.key === key) setReadIds(readUpdateIds(key));
    };
    setReadIds(readUpdateIds(key));
    window.addEventListener('storage', syncReadIds);
    return () => window.removeEventListener('storage', syncReadIds);
  }, [key]);
  useEffect(() => {
    mounted.current = true;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    // 切换过滤时重新从第一页读取，避免混入另一种过滤的分页。
    loadedOlder.current = false;
    setItems([]);
    setCursor(undefined);
    setLoading(true);
    async function refresh() {
      try {
        const page = await client.goalUpdates();
        if (!stopped) {
          setItems((old) => mergeUpdates(old, page.items));
          if (!loadedOlder.current) setCursor(page.nextCursor);
          setError('');
        }
      } catch {
        if (!stopped) setError(t('desktop.goal.reconnecting'));
      } finally {
        if (!stopped) {
          setLoading(false);
          timer = setTimeout(() => void refresh(), 4000);
        }
      }
    }
    void refresh();
    return () => {
      mounted.current = false;
      stopped = true;
      clearTimeout(timer);
    };
  }, []);
  async function more() {
    if (morePending.current || !cursor) return;
    morePending.current = true;
    loadedOlder.current = true;
    setLoadingMore(true);
    try {
      const page = await client.goalUpdates(cursor);
      if (mounted.current) {
        setItems((old) => mergeUpdates(old, page.items));
        setCursor(page.nextCursor);
        setError('');
      }
    } catch {
      if (mounted.current) setError(t('desktop.goal.olderUpdatesFailed'));
    } finally {
      morePending.current = false;
      if (mounted.current) setLoadingMore(false);
    }
  }
  const hasUnread = items.some((item) => !readIds.has(item.updateId));
  useEffect(() => {
    if (!isOpen || !hasUnread) return;
    const next = new Set([
      ...readUpdateIds(key),
      ...readIds,
      ...items.map((item) => item.updateId),
    ]);
    setReadIds(next);
    try {
      localStorage.setItem(key, JSON.stringify([...next]));
    } catch {
      // Reading still clears the badge in this window when storage is unavailable.
    }
  }, [isOpen, hasUnread, items, key, readIds]);
  return {
    items,
    cursor,
    loading,
    loadingMore,
    error,
    more,
    hasUnread: !isOpen && hasUnread,
  };
}

export function GoalUpdatesPanel({
  feed,
  onGoal,
  onIdeas,
}: {
  feed: ReturnType<typeof useGoalUpdates>;
  onGoal(id: string): boolean;
  onIdeas(): void;
}) {
  const { items, cursor, loading, loadingMore, error, more } = feed;
  const [selected, setSelected] = useState<GoalUpdate>();
  const [goalError, setGoalError] = useState(false);

  function openUpdate(item: GoalUpdate) {
    setGoalError(false);
    setSelected(item);
  }
  function openGoal(id: string) {
    if (onGoal(id)) {
      setSelected(undefined);
      setGoalError(false);
    } else setGoalError(true);
  }
  return (
    <div className="items-pane items-progress">
      <div className="items-pane-body">
        {error && (
          <p role="alert" className="followup-error">
            {error}
          </p>
        )}
        {loading ? (
          <p role="status">
            <LoadingLabel>{t('desktop.goal.updatesLoading')}</LoadingLabel>
          </p>
        ) : !items.length && !cursor && !error ? (
          <div className="updates-empty">
            <span>{t('desktop.goal.updatesEmpty')}</span>
            <button type="button" className="pill" onClick={onIdeas}>
              {t('desktop.goal.startWithIdeas')}
            </button>
          </div>
        ) : null}
        {goalError && !selected && (
          <p role="alert" className="followup-error">
            {t('desktop.goal.openFailed')}
          </p>
        )}
        {items.map((item) => (
          <article className="goal-update" key={item.updateId}>
            <span className="update-kind" aria-label={t('desktop.goal.activity')}>
              <Icon name="globe" />
            </span>
            <div className="update-content">
              <div className="update-heading">
                <h3 className="update-title">
                  <button type="button" onClick={() => openUpdate(item)}>
                    <span>{item.title}</span>
                    <Icon name="chevron" />
                  </button>
                </h3>
                <time dateTime={item.publishedAt}>{formatUpdateTime(item.publishedAt)}</time>
              </div>
              <div className="update-preview">
                <MessageMarkdown text={item.content} />
              </div>
              {item.card && (
                <button
                  type="button"
                  className="update-result"
                  onClick={() => openUpdate(item)}
                  aria-label={t('desktop.goal.viewNamed', { title: String(item.title) })}
                >
                  <UpdateMetrics card={item.card} compact />
                </button>
              )}
              <button type="button" className="update-goal" onClick={() => openGoal(item.goalId)}>
                <Icon name="goals" />
                <span>{item.goalTitle}</span>
              </button>
            </div>
          </article>
        ))}
        {cursor && (
          <button className="pill" disabled={loadingMore} onClick={() => void more()}>
            {loadingMore ? (
              <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
            ) : (
              t('desktop.goal.olderUpdates')
            )}
          </button>
        )}
        <OverlayPresence>
          {selected && (
            <Drawer
              title={selected.title}
              className="prd-dialog update-detail-dialog"
              onClose={() => {
                setSelected(undefined);
                setGoalError(false);
              }}
            >
              <MessageMarkdown text={selected.content} />
              {selected.card && (
                <div className="update-result">
                  <UpdateMetrics card={selected.card} />
                </div>
              )}
              <EvidenceLinks refs={selected.evidenceRefs} />
              {goalError && (
                <p role="alert" className="followup-error">
                  {t('desktop.goal.openFailed')}
                </p>
              )}
              <button
                type="button"
                className="update-goal update-detail-goal"
                onClick={() => openGoal(selected.goalId)}
              >
                <Icon name="goals" />
                <span>{selected.goalTitle}</span>
                <Icon name="chevron" />
              </button>
            </Drawer>
          )}
        </OverlayPresence>
      </div>
    </div>
  );
}
function formatUpdateTime(value: string) {
  const date = new Date(value);
  const time = date.toLocaleTimeString(desktopLanguage(), { hour: '2-digit', minute: '2-digit' });
  return `${date.toDateString() === new Date().toDateString() ? t('desktop.goal.today') : date.toLocaleDateString(desktopLanguage(), { month: 'long', day: 'numeric' })} ${time}`;
}
function UpdateMetrics({
  card,
  compact = false,
}: {
  card: NonNullable<GoalUpdate['card']>;
  compact?: boolean;
}) {
  return (
    <>
      <small>{card.title}</small>
      {card.metrics.map((metric, index) => (
        <div className="update-metric" key={index}>
          <div>
            <strong>{metric.label}</strong>
            {!compact && (
              <>
                <p>{metric.target}</p>
                <p>{metric.note}</p>
              </>
            )}
          </div>
          <b>{metric.value}</b>
        </div>
      ))}
    </>
  );
}
