import { desktopIdentity } from './account-client.js';
import { IconButton } from './components.js';
import { useEffect, useRef, useState } from 'react';
import {
  backgroundBudgetLimits,
  type BackgroundBudgetSnapshot,
  type BackgroundBudgetUpdate,
  type BackgroundPause,
} from '@hh/contracts';
import { client } from './chat-client.js';
import { desktopLanguage, t } from './locale.js';

function formatBudgetReset(cycleEnd: string, timezone: string) {
  const date = new Date(cycleEnd);
  const format = (timeZone: string) =>
    date.toLocaleString(desktopLanguage(), { timeZone, hourCycle: 'h23' });
  try {
    return { reset: format(timezone), timezone };
  } catch {
    return { reset: format('UTC'), timezone: 'UTC' };
  }
}

export function BackgroundBudgetNotice({
  onOpen,
  pause,
}: {
  onOpen?: () => void;
  pause: BackgroundPause;
}) {
  if (pause.reason !== 'background_budget_exhausted')
    return (
      <p className="background-budget-notice" role="status">
        {t(
          pause.reason === 'storage_upgrade_pending'
            ? 'budget.storagePending'
            : 'budget.unavailable',
        )}
      </p>
    );
  const budget = pause.budget;
  return (
    <p className="background-budget-notice" role="status">
      {t('budget.paused')}{' '}
      {budget &&
        t('budget.pauseDetails', {
          used: budget.usedTokens.toLocaleString(desktopLanguage()),
          limit: budget.limit.toLocaleString(desktopLanguage()),
          ...formatBudgetReset(budget.cycleEnd, budget.timezone),
        })}{' '}
      <a href="#background-budget" onClick={onOpen}>
        {t('budget.open')}
      </a>
    </p>
  );
}

// Returning to this page must observe any edit the previous instance already started.
let pendingWrite:
  | { identity: string | null; request: Promise<BackgroundBudgetSnapshot> }
  | undefined;

function writeBudget(save: typeof client.saveBackgroundBudget, change: BackgroundBudgetUpdate) {
  const identity = desktopIdentity();
  const write = async () => {
    if (desktopIdentity() !== identity) throw new Error('identity_changed');
    return save(change);
  };
  const request =
    pendingWrite?.identity === identity ? pendingWrite.request.then(write, write) : write();
  pendingWrite = { identity, request };
  const clear = () => {
    if (pendingWrite?.request === request) pendingWrite = undefined;
  };
  void request.then(clear, clear);
  return request;
}

export function BackgroundBudgetCard({
  load = client.backgroundBudget,
  save = client.saveBackgroundBudget,
}: {
  load?: typeof client.backgroundBudget;
  save?: typeof client.saveBackgroundBudget;
}) {
  const [snapshot, setSnapshot] = useState<BackgroundBudgetSnapshot>();
  const [draftLimit, setDraftLimit] = useState<string>();
  const [pendingReminder, setPendingReminder] = useState<boolean>();
  const [draftResetTime, setDraftResetTime] = useState<string>();
  const [error, setError] = useState<'' | 'load' | 'save' | 'reminder'>('');
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const generation = useRef(0);
  const savingRef = useRef(false);
  useEffect(() => {
    let closed = false;
    async function read() {
      if (savingRef.current) return;
      const request = ++generation.current;
      if (pendingWrite?.identity === desktopIdentity())
        await Promise.allSettled([pendingWrite.request]);
      if (closed || request !== generation.current) return;
      try {
        const value = await load();
        if (!closed && request === generation.current) {
          setSnapshot(value);
          setError((current) => (current === 'load' ? '' : current));
        }
      } catch {
        if (!closed && request === generation.current) setError('load');
      }
    }
    void read();
    const timer = setInterval(() => void read(), 30_000);
    return () => {
      closed = true;
      clearInterval(timer);
      generation.current++;
    };
  }, [load, refresh]);
  const limit =
    draftLimit ?? (snapshot?.limit === null ? 'unlimited' : String(snapshot?.limit ?? 100_000_000));
  const limitChanged =
    snapshot && limit !== (snapshot.limit === null ? 'unlimited' : String(snapshot.limit));
  const resetTime = draftResetTime ?? snapshot?.resetTime ?? '08:00';
  const resetTimeChanged = snapshot && resetTime !== snapshot.resetTime;
  const changed = limitChanged || resetTimeChanged;
  const budgetReset = snapshot && formatBudgetReset(snapshot.cycleEnd, snapshot.timezone);
  const format = (value: number | null) =>
    value === null ? '—' : value.toLocaleString(desktopLanguage());
  async function submit() {
    if (savingRef.current || !changed) return;
    savingRef.current = true;
    generation.current++;
    setSaving(true);
    setSaved(false);
    setError('');
    try {
      const value = await writeBudget(save, {
        ...(limitChanged
          ? {
              limit:
                limit === 'unlimited' ? null : (Number(limit) as BackgroundBudgetSnapshot['limit']),
            }
          : {}),
        ...(resetTimeChanged ? { resetTime } : {}),
      });
      setSnapshot(value);
      setDraftLimit((current) => (current === draftLimit ? undefined : current));
      setDraftResetTime((current) => (current === draftResetTime ? undefined : current));
      setSaved(true);
    } catch {
      setError('save');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }
  async function changeReminder(remindersEnabled: boolean) {
    const request = ++generation.current;
    savingRef.current = true;
    setPendingReminder(remindersEnabled);
    setError('');
    setSaved(false);
    try {
      const value = await writeBudget(save, { remindersEnabled });
      if (request === generation.current) setSnapshot(value);
    } catch {
      if (request === generation.current) {
        // A lost response can follow a committed update. Read back before offering another edit.
        setSnapshot(undefined);
        setError('reminder');
        setRefresh((v) => v + 1);
      }
    } finally {
      if (request === generation.current) {
        savingRef.current = false;
        setPendingReminder(undefined);
      }
    }
  }
  return (
    <section className="background-budget-card" aria-labelledby="background-budget-title">
      <div className="usage-section-heading">
        <h3 id="background-budget-title">{t('budget.title')}</h3>
        <IconButton
          icon="refresh"
          label={t('budget.refresh')}
          disabled={saving || pendingReminder !== undefined}
          onClick={() => setRefresh((v) => v + 1)}
        />
      </div>
      <p className="usage-note">{t('budget.scope')}</p>
      {error === 'reminder' && snapshot && (
        <p role="alert" className="usage-error">
          {t('settings.output.changeUnconfirmed')}
        </p>
      )}
      {(error === 'load' || error === 'save') && (
        <p role="alert" className="usage-error">
          {t(error === 'save' ? 'budget.saveError' : 'budget.loadError')}{' '}
          <button
            type="button"
            disabled={saving}
            onClick={() => (error === 'save' ? void submit() : setRefresh((v) => v + 1))}
          >
            {t('settings.modelUsage.retry')}
          </button>
        </p>
      )}
      {!snapshot && error !== 'load' && <p role="status">{t('budget.loading')}</p>}
      {snapshot && budgetReset && (
        <>
          <div className="budget-totals">
            <div>
              {t('budget.used')}
              <strong data-testid="budget-used">{format(snapshot.usedTokens)}</strong>
            </div>
            {snapshot.limit !== null && (
              <div>
                {t('budget.remaining')}
                <strong>{format(snapshot.remainingTokens)}</strong>
              </div>
            )}
          </div>
          {snapshot.limit !== null && snapshot.usedRatio !== null && (
            <div className="budget-progress">
              <progress
                aria-label={t('budget.progress')}
                max={1}
                value={Math.min(1, snapshot.usedRatio)}
              />{' '}
              <span>{(snapshot.usedRatio * 100).toFixed(1)}%</span>
            </div>
          )}
          <dl className="budget-details">
            <div>
              <dt>{t('budget.currentLevel')}</dt>
              <dd>
                <span
                  className={`budget-level budget-level-${snapshot.allowed ? snapshot.mergeLevel : 'exhausted'}`}
                >
                  {t(`budget.level.${snapshot.allowed ? snapshot.mergeLevel : 'exhausted'}`)}
                </span>
              </dd>
            </div>
            <div>
              <dt>{t('budget.reset')}</dt>
              <dd>
                <time dateTime={snapshot.cycleEnd}>{budgetReset.reset}</time> ·{' '}
                {budgetReset.timezone}
              </dd>
            </div>
          </dl>
          {snapshot.pendingTimezone && (
            <p className="usage-note">
              {t('budget.pendingTimezone', { timezone: snapshot.pendingTimezone })}
            </p>
          )}
          <form
            className="budget-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <div className="budget-setting-row">
              <div className="budget-setting-copy">
                <label htmlFor="budget-limit">{t('budget.limit')}</label>
                <small id="budget-limit-help">{t('budget.limitHelp')}</small>
              </div>
              <select
                id="budget-limit"
                aria-describedby="budget-limit-help"
                disabled={saving}
                value={limit}
                onChange={(e) => {
                  setDraftLimit(e.target.value);
                  setSaved(false);
                }}
              >
                {backgroundBudgetLimits.map((value) => (
                  <option key={value} value={value}>
                    {format(value)} Token
                  </option>
                ))}
                <option value="unlimited">{t('budget.unlimited')}</option>
              </select>
            </div>
            <div className="budget-setting-row">
              <div className="budget-setting-copy">
                <label htmlFor="budget-reset-hour">{t('budget.resetTime')}</label>
                <small id="budget-reset-help">{t('budget.resetHelp')}</small>
              </div>
              <div
                className="budget-time-picker"
                role="group"
                aria-label={t('budget.resetTime')}
                aria-describedby="budget-reset-help"
              >
                <select
                  id="budget-reset-hour"
                  aria-label={t('budget.resetHour')}
                  disabled={saving}
                  value={resetTime.slice(0, 2)}
                  onChange={(e) => {
                    setDraftResetTime(`${e.target.value}:${resetTime.slice(3, 5)}`);
                    setSaved(false);
                  }}
                >
                  {Array.from({ length: 24 }, (_, hour) => {
                    const value = String(hour).padStart(2, '0');
                    return (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    );
                  })}
                </select>
                <span aria-hidden="true">:</span>
                <select
                  aria-label={t('budget.resetMinute')}
                  disabled={saving}
                  value={resetTime.slice(3, 5)}
                  onChange={(e) => {
                    setDraftResetTime(`${resetTime.slice(0, 2)}:${e.target.value}`);
                    setSaved(false);
                  }}
                >
                  {Array.from({ length: 60 }, (_, minute) => {
                    const value = String(minute).padStart(2, '0');
                    return (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    );
                  })}
                </select>
              </div>
            </div>
            {changed && (
              <div className="budget-form-actions">
                <button
                  type="submit"
                  className="pill primary"
                  disabled={saving || pendingReminder !== undefined}
                >
                  {saving ? t('budget.saving') : t('budget.save')}
                </button>
              </div>
            )}
          </form>
          {saved && (
            <p role="status" className="usage-note">
              {t('budget.saved')}
            </p>
          )}
          <div className="budget-setting-row">
            <div className="budget-setting-copy">
              <label htmlFor="budget-reminders">{t('budget.remindersEnabled')}</label>
              <small id="budget-reminders-help">{t('budget.remindersHelp')}</small>
            </div>
            <input
              id="budget-reminders"
              className="budget-switch"
              aria-describedby="budget-reminders-help"
              type="checkbox"
              role="switch"
              checked={pendingReminder ?? snapshot.remindersEnabled}
              disabled={saving}
              onChange={(e) => void changeReminder(e.target.checked)}
            />
          </div>
          <div className="budget-coverage">
            {(['user', 'background', 'unknown'] as const).map((source) => (
              <div key={source}>
                <strong>{t(`budget.source.${source}`)}</strong>
                <span>{format(snapshot.usage[source].totalTokens)} Token</span>
                <small>
                  {t('budget.coverage', {
                    known: snapshot.usage[source].usageCalls,
                    total: snapshot.usage[source].calls,
                  })}
                </small>
              </div>
            ))}
          </div>
          <p className="usage-note">{t('budget.accounting')}</p>
          <p className="usage-note">{t('budget.boundary')}</p>
        </>
      )}
    </section>
  );
}
