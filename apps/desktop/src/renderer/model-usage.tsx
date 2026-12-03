import { IconButton } from './components.js';
import { modelUsagePages, type ModelUsagePage } from './model-usage-navigation.js';
import { BackgroundBudgetCard } from './background-budget.js';
import { desktopLanguage, modelUsageGroupTitle, t } from './locale.js';
import { LoadingLabel } from './loading.js';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  modelUsageScenarios,
  modelUsageSources,
  type ModelUsageScenario,
  type ModelUsageSource,
  type ModelUsageReport,
  type ModelUsageTotals,
  type ModelUsageGroup,
} from '@hh/contracts';
import { sumUsageTotals } from '@hh/model-usage/totals';
import { client } from './chat-client.js';
import './model-usage.css';

const labels: Record<ModelUsageScenario, string> = {
  main_chat: t('settings.modelUsage.mainChat'),
  side_chat: t('settings.modelUsage.sideChat'),
  goal_chat: t('settings.modelUsage.goalSession'),
  event_decision: t('settings.modelUsage.eventDecision'),
  memory_generation: t('settings.modelUsage.memoryGeneration'),
  memory_graph: t('desktop.developerTools.memoryGraph'),
};
const colors: Record<ModelUsageScenario, string> = {
  main_chat: '#006edb',
  side_chat: '#9a6fe8',
  goal_chat: '#27aa9a',
  event_decision: '#ef9446',
  memory_generation: '#83b7ed',
  memory_graph: '#a4773d',
};
const number = (value: number | null) =>
  value === null ? '—' : value.toLocaleString(desktopLanguage());
const percent = (value: number | null) => (value === null ? '—' : `${(value * 100).toFixed(1)}%`);
export const dateText = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
export const moveDate = (value: string, days: number) =>
  new Date(Date.parse(value) + days * 86400000).toISOString().slice(0, 10);
const initialRange = () => {
  const endDate = dateText(new Date());
  return { startDate: moveDate(endDate, -6), endDate };
};
const coverage = (v: ModelUsageTotals) =>
  t('settings.modelUsage.usageRecordsCacheRecords', {
    usageCalls: v.usageCalls,
    calls: v.calls,
    cacheCalls: v.cacheCalls,
    calls4: v.calls,
  });

function DailyChart({ report }: { report: ModelUsageReport }) {
  const max = Math.max(
    1,
    ...report.days.map((d) => d.scenarios.reduce((n, s) => n + (s.totals.totalTokens ?? 0), 0)),
  );
  const top = Math.max(1000, Math.ceil(max / 1000) * 1000);
  const step = 412 / report.days.length;
  return (
    <section className="usage-chart" aria-labelledby="usage-daily-title">
      <h3 id="usage-daily-title">
        {t('settings.modelUsage.dailyUsage')}
        <small>{t('settings.modelUsage.byPurposeTokens')}</small>
      </h3>
      <svg
        viewBox="0 0 480 186"
        role="img"
        aria-label={t('settings.modelUsage.dailyTokenUsageStackedBy')}
      >
        {[0, 0.5, 1].map((t) => (
          <g key={t}>
            <line x1="56" x2="468" y1={142 - t * 120} y2={142 - t * 120} />
            <text x="48" y={146 - t * 120} textAnchor="end">
              {new Intl.NumberFormat(desktopLanguage(), {
                notation: 'compact',
                maximumFractionDigits: 1,
              }).format(top * t)}
            </text>
          </g>
        ))}
        {report.days.map((day, i) => {
          let y = 142;
          const x = 56 + step * i;
          return (
            <g key={day.date}>
              {day.scenarios.map((s) => {
                const h = ((s.totals.totalTokens ?? 0) / top) * 120;
                y -= h;
                return (
                  <rect
                    key={s.scenario}
                    x={x + step * 0.22}
                    y={y}
                    width={step * 0.56}
                    height={h}
                    fill={colors[s.scenario]}
                  >
                    <title>
                      {day.date} · {labels[s.scenario]}: {number(s.totals.totalTokens)} tokens;
                      {coverage(s.totals)}
                    </title>
                  </rect>
                );
              })}
              {(i === 0 ||
                i === report.days.length - 1 ||
                i % Math.max(1, Math.ceil(report.days.length / 7)) === 0) && (
                <text x={x + step * 0.5} y="163" textAnchor="middle">
                  {day.date.slice(5).replace('-', '/')}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <div className="usage-legend">
        {report.scenarios.map((s) => (
          <span key={s.scenario}>
            <i style={{ background: colors[s.scenario] }} />
            {labels[s.scenario]} <b>{number(s.totals.totalTokens)}</b>
          </span>
        ))}
      </div>
    </section>
  );
}

function CacheChart({ report }: { report: ModelUsageReport }) {
  const [selected, setSelected] = useState<readonly ModelUsageScenario[]>(modelUsageScenarios);
  const step = 410 / Math.max(1, report.days.length - 1);
  return (
    <section className="usage-chart" aria-labelledby="usage-cache-title">
      <h3 id="usage-cache-title">
        {t('settings.modelUsage.cacheHitRateTrend')}
        <small>{t('settings.modelUsage.comparePurposes')}</small>
      </h3>
      <div className="usage-legend usage-toggles">
        {modelUsageScenarios.map((s) => (
          <label key={s}>
            <input
              type="checkbox"
              checked={selected.includes(s)}
              style={{ accentColor: colors[s] }}
              onChange={(e) =>
                setSelected((previous) =>
                  e.target.checked ? [...previous, s] : previous.filter((v) => v !== s),
                )
              }
            />
            {labels[s]}
          </label>
        ))}
      </div>
      <svg
        viewBox="0 0 480 162"
        role="img"
        aria-label={t('settings.modelUsage.cacheHitRatesByPurpose')}
      >
        {[0, 0.5, 1].map((t) => (
          <g key={t}>
            <line x1="54" x2="464" y1={120 - t * 96} y2={120 - t * 96} />
            <text x="46" y={124 - t * 96} textAnchor="end">
              {t * 100}%
            </text>
          </g>
        ))}
        {selected.map((s) => {
          let previous = false;
          const points = report.days.map((d, i) => {
            const rate = d.scenarios.find((v) => v.scenario === s)!.totals.cacheHitRate;
            if (rate === null) {
              previous = false;
              return null;
            }
            const x = 54 + i * step,
              y = 120 - rate * 96;
            const command = `${previous ? 'L' : 'M'}${x},${y}`;
            previous = true;
            return { x, y, command, date: d.date, rate };
          });
          return (
            <g key={s}>
              <path
                d={points.map((p) => p?.command ?? '').join(' ')}
                stroke={colors[s]}
                fill="none"
                strokeWidth="1.8"
              />
              {points.map(
                (p) =>
                  p && (
                    <circle key={p.date} cx={p.x} cy={p.y} r="2.7" fill="white" stroke={colors[s]}>
                      <title>
                        {p.date} · {labels[s]}: {percent(p.rate)}
                      </title>
                    </circle>
                  ),
              )}
            </g>
          );
        })}
        {report.days.map(
          (d, i) =>
            (i === 0 ||
              i === report.days.length - 1 ||
              i % Math.max(1, Math.ceil(report.days.length / 7)) === 0) && (
              <text key={d.date} x={54 + i * step} y="144" textAnchor="middle">
                {d.date.slice(5).replace('-', '/')}
              </text>
            ),
        )}
      </svg>
      {!selected.length && (
        <p className="usage-note">{t('settings.modelUsage.selectPurposesToViewTheir')}</p>
      )}
      <div className="usage-cache-summary">
        {report.scenarios
          .filter((s) => selected.includes(s.scenario))
          .map((s) => (
            <div key={s.scenario}>
              <span>
                <i style={{ background: colors[s.scenario] }} />
                {labels[s.scenario]}
              </span>
              <strong>{percent(s.totals.cacheHitRate)}</strong>
              <small>
                {t('settings.modelUsage.cacheReads')}
                {number(s.totals.cachedInputTokens)}
              </small>
              <small>{coverage(s.totals)}</small>
            </div>
          ))}
      </div>
      <p className="usage-note">{t('settings.modelUsage.cacheReadsDividedByInput')}</p>
    </section>
  );
}

function ModelTable({ groups }: { groups: readonly ModelUsageGroup[] }) {
  return (
    <div
      className="usage-table-scroll"
      role="region"
      aria-label={t('settings.modelUsage.modelTokenDetailsScrollableHorizontally')}
      tabIndex={0}
    >
      <table>
        <thead>
          <tr>
            {[
              t('settings.modelUsage.model'),
              t('settings.modelUsage.input'),
              t('settings.modelUsage.output'),
              t('settings.modelUsage.cacheReads'),
              t('settings.modelUsage.cacheWrites'),
              t('settings.modelUsage.hitRate'),
              t('settings.modelUsage.reasoningOutput'),
              t('settings.modelUsage.totalTokens'),
            ].map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {groups.map((g, i) => (
            <tr key={i}>
              <th scope="row">
                {g.model ?? t('settings.modelUsage.modelUnavailable')}
                {g.provider && <small>{g.provider}</small>}
              </th>
              <td>{number(g.totals.inputTokens)}</td>
              <td>{number(g.totals.outputTokens)}</td>
              <td>{number(g.totals.cachedInputTokens)}</td>
              <td>{number(g.totals.cacheWriteTokens)}</td>
              <td>{percent(g.totals.cacheHitRate)}</td>
              <td>{number(g.totals.reasoningOutputTokens)}</td>
              <td>{number(g.totals.totalTokens)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function UsageDetails({ report }: { report: ModelUsageReport }) {
  const [scenario, setScenario] = useState<ModelUsageScenario | 'all'>('all');
  const [mode, setMode] = useState<'session' | 'model'>('session');
  const [search, setSearch] = useState('');
  const filtered = report.groups.filter(
    (g) =>
      (scenario === 'all' || g.scenario === scenario) &&
      `${modelUsageGroupTitle(g)} ${g.model ?? ''} ${g.provider ?? ''}`
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const sessions = (groups: ModelUsageGroup[]) => {
    const map = new Map<string, ModelUsageGroup[]>();
    for (const group of groups) {
      const values = map.get(group.sessionId) ?? [];
      values.push(group);
      map.set(group.sessionId, values);
    }
    return [...map.values()].sort(
      (a, b) =>
        (sumUsageTotals(b.map((g) => g.totals)).totalTokens ?? -1) -
        (sumUsageTotals(a.map((g) => g.totals)).totalTokens ?? -1),
    );
  };
  const models = new Map<string, ModelUsageGroup[]>();
  for (const group of filtered) {
    const key = JSON.stringify([group.model, group.provider]);
    const values = models.get(key) ?? [];
    values.push(group);
    models.set(key, values);
  }
  return (
    <section className="usage-details" aria-label={t('settings.modelUsage.usageDetails')}>
      <div className="usage-section-heading">
        <h3>{t('settings.modelUsage.usageDetails')}</h3>
        <div className="usage-segment">
          {(['session', 'model'] as const).map((m) => (
            <button key={m} aria-pressed={mode === m} onClick={() => setMode(m)}>
              {m === 'session'
                ? t('settings.modelUsage.bySession')
                : t('settings.modelUsage.byModel')}
            </button>
          ))}
        </div>
      </div>
      <div
        className="usage-filters"
        role="group"
        aria-label={t('settings.modelUsage.filterByPurpose')}
      >
        {(['all', ...modelUsageScenarios] as const).map((s) => (
          <button key={s} aria-pressed={scenario === s} onClick={() => setScenario(s)}>
            {s === 'all' ? t('settings.modelUsage.all') : labels[s]}
          </button>
        ))}
      </div>
      <input
        type="search"
        className="usage-search"
        aria-label={t('settings.modelUsage.searchSessionsOrModels')}
        placeholder={t('settings.modelUsage.searchSessionsOrModels')}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {!filtered.length && (
        <p className="usage-note">{t('settings.modelUsage.noUsageRecordsMatchThese')}</p>
      )}
      {mode === 'model'
        ? [...models.values()].map((groups, i) => {
            const totals = sumUsageTotals(groups.map((g) => g.totals));
            return (
              <details className="usage-group" key={i}>
                <summary>
                  <strong>{groups[0]!.model ?? t('settings.modelUsage.modelUnavailable')}</strong>
                  <small>{groups[0]!.provider}</small>
                  <b>{number(totals.totalTokens)} Token</b>
                </summary>
                <ModelTable groups={[{ ...groups[0]!, totals }]} />
                <p className="usage-note">{coverage(totals)}</p>
                {modelUsageScenarios.map((s) => {
                  const items = groups.filter((g) => g.scenario === s);
                  return (
                    items.length > 0 && (
                      <div className="usage-model-scene" key={s}>
                        <span>{labels[s]}</span>
                        <span>
                          {number(sumUsageTotals(items.map((g) => g.totals)).totalTokens)} Token
                        </span>
                      </div>
                    )
                  );
                })}
              </details>
            );
          })
        : modelUsageScenarios.map((s) => {
            const groups = filtered.filter((g) => g.scenario === s);
            if (!groups.length) return null;
            const list = sessions(groups);
            const totals = sumUsageTotals(groups.map((g) => g.totals));
            return (
              <details className="usage-group" key={s} open>
                <summary>
                  <strong>{labels[s]}</strong>
                  <small>
                    {list.length}{' '}
                    {s === 'event_decision' || s === 'memory_generation' || s === 'memory_graph'
                      ? t('settings.modelUsage.taskGroups')
                      : t('settings.modelUsage.sessions')}
                  </small>
                  <b>{number(totals.totalTokens)} Token</b>
                </summary>
                {list.map((items) => (
                  <details className="usage-session" key={items[0]!.sessionId}>
                    <summary>
                      <span>{modelUsageGroupTitle(items[0]!) || labels[s]}</span>
                      <small>
                        {items.length}
                        {t('settings.modelUsage.models')}
                      </small>
                      <b>{number(sumUsageTotals(items.map((g) => g.totals)).totalTokens)}</b>
                    </summary>
                    <ModelTable groups={items} />
                    <p className="usage-note">
                      {coverage(sumUsageTotals(items.map((g) => g.totals)))}
                    </p>
                  </details>
                ))}
              </details>
            );
          })}
    </section>
  );
}

const sourceTabs = ['all', ...modelUsageSources] as const;

function navigateTabs(event: KeyboardEvent<HTMLDivElement>) {
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const index = tabs.indexOf(event.target as HTMLButtonElement);
  const next = {
    ArrowLeft: (index + tabs.length - 1) % tabs.length,
    ArrowRight: (index + 1) % tabs.length,
    Home: 0,
    End: tabs.length - 1,
  }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  tabs[next]!.focus();
  tabs[next]!.click();
}

export function ModelUsagePanel({
  page,
  onNavigate,
  load = client.modelUsage,
  loadBudget = client.backgroundBudget,
  saveBudget = client.saveBackgroundBudget,
}: {
  page: ModelUsagePage;
  onNavigate(page: ModelUsagePage): void;
  load?: typeof client.modelUsage;
  loadBudget?: typeof client.backgroundBudget;
  saveBudget?: typeof client.saveBackgroundBudget;
}) {
  const budgetPage = page === 'background-budget';
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [page]);
  const pageLabels = {
    'model-usage': t('settings.nav.usage'),
    'usage-details': t('settings.modelUsage.usageDetails'),
    'background-budget': t('budget.taskQuota'),
  };
  const [source, setSource] = useState<ModelUsageSource | 'all'>('all');
  const [range, setRange] = useState(initialRange);
  const [draft, setDraft] = useState(range);
  const [invalidRange, setInvalidRange] = useState(false);
  const [preset, setPreset] = useState<number | null>(7);
  const [report, setReport] = useState<ModelUsageReport>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let stale = false;
    setLoading(true);
    setError('');
    setReport(undefined);
    load({
      ...range,
      utcOffsetMinutes: -new Date().getTimezoneOffset(),
      ...(source === 'all' ? {} : { source }),
    })
      .then(
        (value) => {
          if (!stale) setReport(value);
        },
        () => {
          if (!stale) setError(t('settings.modelUsage.couldNotLoadModelUsage'));
        },
      )
      .finally(() => {
        if (!stale) setLoading(false);
      });
    return () => {
      stale = true;
    };
  }, [range.startDate, range.endDate, refresh, load, source]);
  function choose(days: number) {
    const endDate = dateText(new Date());
    const next = { startDate: moveDate(endDate, 1 - days), endDate };
    setPreset(days);
    setRange(next);
    setDraft(next);
    setInvalidRange(false);
  }
  function shift(direction: number) {
    const days = (Date.parse(range.endDate) - Date.parse(range.startDate)) / 86400000 + 1;
    const next = {
      startDate: moveDate(range.startDate, days * direction),
      endDate: moveDate(range.endDate, days * direction),
    };
    setRange(next);
    setDraft(next);
    setInvalidRange(false);
    setPreset(null);
  }
  function apply(next: typeof range) {
    if (
      !next.startDate ||
      !next.endDate ||
      next.startDate > next.endDate ||
      Date.parse(next.endDate) - Date.parse(next.startDate) >= 366 * 86400000
    ) {
      setInvalidRange(true);
      return;
    }
    setRange(next);
    setDraft(next);
    setInvalidRange(false);
    setPreset(null);
  }
  return (
    <div className="model-usage-panel">
      <div
        className="panel-scope-tabs usage-page-tabs"
        role="tablist"
        onKeyDown={navigateTabs}
        aria-label={t('settings.nav.usage')}
      >
        {modelUsagePages.map((item) => (
          <button
            key={item}
            id={`usage-tab-${item}`}
            role="tab"
            aria-selected={page === item}
            aria-controls={`usage-page-${item}`}
            type="button"
            tabIndex={page === item ? 0 : -1}
            onClick={() => onNavigate(item)}
          >
            {pageLabels[item]}
          </button>
        ))}
      </div>
      <div className="usage-toolbar" hidden={budgetPage}>
        <div className="usage-toolbar-row">
          <div className="usage-segment">
            {[1, 7, 30].map((d) => (
              <button key={d} aria-pressed={preset === d} onClick={() => choose(d)}>
                {d === 1
                  ? t('settings.modelUsage.today')
                  : t('settings.modelUsage.lastDays', { d: d })}
              </button>
            ))}
            <button aria-pressed={preset === null} onClick={() => setPreset(null)}>
              {t('settings.modelUsage.custom')}
            </button>
          </div>
          <form
            className="usage-dates"
            onSubmit={(e) => {
              e.preventDefault();
              const values = new FormData(e.currentTarget);
              apply({
                startDate: String(values.get('startDate')),
                endDate: String(values.get('endDate')),
              });
            }}
          >
            <input
              type="date"
              name="startDate"
              aria-label={t('settings.modelUsage.startDate')}
              aria-invalid={invalidRange || undefined}
              aria-describedby={invalidRange ? 'usage-range-error' : undefined}
              value={draft.startDate}
              onChange={(e) => {
                setPreset(null);
                setDraft({ ...draft, startDate: e.target.value });
              }}
            />
            <span>—</span>
            <input
              type="date"
              name="endDate"
              aria-label={t('settings.modelUsage.endDate')}
              aria-invalid={invalidRange || undefined}
              aria-describedby={invalidRange ? 'usage-range-error' : undefined}
              value={draft.endDate}
              onChange={(e) => {
                setPreset(null);
                setDraft({ ...draft, endDate: e.target.value });
              }}
            />
            <button type="submit" className="usage-apply">
              {t('settings.modelUsage.apply')}
            </button>
            <button
              type="button"
              aria-label={t('settings.modelUsage.previousPeriod')}
              onClick={() => shift(-1)}
            >
              ‹
            </button>
            <button
              type="button"
              aria-label={t('settings.modelUsage.nextPeriod')}
              onClick={() => shift(1)}
            >
              ›
            </button>
          </form>
          <IconButton
            icon="refresh"
            label={t('settings.modelUsage.refreshModelUsage')}
            onClick={() => setRefresh((v) => v + 1)}
          />
        </div>
        {invalidRange && (
          <p id="usage-range-error" role="alert" className="usage-range-error">
            {t('settings.modelUsage.selectAValidDateRange')}
          </p>
        )}
      </div>
      <div className="usage-source-filter" hidden={budgetPage}>
        <div
          className="panel-scope-tabs usage-source-tabs"
          role="tablist"
          aria-label={t('budget.sourceFilter')}
          onKeyDown={navigateTabs}
        >
          {sourceTabs.map((value) => (
            <button
              key={value}
              id={`usage-source-${value}`}
              type="button"
              role="tab"
              aria-selected={source === value}
              aria-controls="usage-source-results"
              tabIndex={source === value ? 0 : -1}
              onClick={() => setSource(value)}
            >
              {t(`budget.source.${value}`)}
            </button>
          ))}
        </div>
      </div>
      <div
        className="usage-scroll"
        ref={scroll}
        role="region"
        aria-label={t('settings.modelUsage.modelUsageScrollableVertically')}
        tabIndex={0}
        aria-busy={!budgetPage && loading}
      >
        <section
          hidden={!budgetPage}
          role="tabpanel"
          id="usage-page-background-budget"
          aria-labelledby="usage-tab-background-budget"
        >
          <BackgroundBudgetCard load={loadBudget} save={saveBudget} />
        </section>
        <div
          id="usage-source-results"
          role="tabpanel"
          aria-labelledby={`usage-source-${source}`}
          hidden={budgetPage}
        >
          {loading && (
            <p role="status" className="usage-note">
              <LoadingLabel>{t('settings.modelUsage.loadingModelUsage')}</LoadingLabel>
            </p>
          )}
          {error && (
            <p role="alert" className="usage-error">
              {error}{' '}
              <button onClick={() => setRefresh((v) => v + 1)}>
                {t('settings.modelUsage.retry')}
              </button>
            </p>
          )}
          {report && (
            <>
              <section
                hidden={page !== 'model-usage'}
                role="tabpanel"
                id="usage-page-model-usage"
                aria-labelledby="usage-tab-model-usage"
              >
                <section
                  className="usage-overview"
                  aria-label={t('settings.modelUsage.usageSummary')}
                >
                  <span>{t('settings.modelUsage.totalTokens')}</span>
                  <strong>{number(report.totals.totalTokens)}</strong>
                  <dl>
                    {[
                      [t('settings.modelUsage.inputTokens'), number(report.totals.inputTokens)],
                      [t('settings.modelUsage.outputTokens'), number(report.totals.outputTokens)],
                      [
                        t('settings.modelUsage.cacheReadTokens'),
                        number(report.totals.cachedInputTokens),
                      ],
                      [t('settings.modelUsage.cacheHitRate'), percent(report.totals.cacheHitRate)],
                    ].map(([label, value]) => (
                      <div key={label}>
                        <dt>{label}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
                <p className="usage-note">
                  {t('settings.modelUsage.inputIncludesCacheReadsAnd')}
                  {coverage(report.totals)}.
                </p>
                {!report.totals.calls ? (
                  <div className="usage-empty">{t('settings.modelUsage.noUsageRecordsInThis')}</div>
                ) : (
                  <>
                    <DailyChart report={report} />
                    <CacheChart report={report} />
                  </>
                )}
                <p className="usage-note">
                  {t('settings.modelUsage.totalsIncludeReportedUsageMissing')}
                </p>
              </section>
              <section
                hidden={page !== 'usage-details'}
                role="tabpanel"
                id="usage-page-usage-details"
                aria-labelledby="usage-tab-usage-details"
              >
                <UsageDetails report={report} />
                <p className="usage-note">
                  {t('settings.modelUsage.totalsIncludeReportedUsageMissing')}
                </p>
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
