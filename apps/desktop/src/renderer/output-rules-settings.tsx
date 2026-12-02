import { useEffect, useRef, useState } from 'react';
import {
  outputReviewModelKey,
  type OutputReviewModelOption,
  type OutputSettings,
} from '@hh/contracts';
import { desktopIdentity } from './account-client.js';
import { client } from './chat-client.js';
import { Icon } from './components.js';
import { UiSelect } from './ui-select.js';
import { t } from './locale.js';
import { LoadingLabel } from './loading.js';

function timeOptions(count: number) {
  return Array.from({ length: count }, (_, n) => ({
    value: String(n),
    label: String(n).padStart(2, '0'),
  }));
}
const hours = timeOptions(24);
const minutes = timeOptions(60);

const cooldownPresets = [0, 5, 10, 15, 30, 60, 120];

function quietHours({
  quietEnabled,
  quietStart,
  quietStartMinute,
  quietEnd,
  quietEndMinute,
}: OutputSettings) {
  return { quietEnabled, quietStart, quietStartMinute, quietEnd, quietEndMinute };
}

type QuietHours = ReturnType<typeof quietHours>;

// Reopening the page must read after any writes the previous instance started.
let pendingWrite:
  | { identity: ReturnType<typeof desktopIdentity>; request: Promise<OutputSettings> }
  | undefined;

function TimePicker({
  label,
  hour,
  minute,
  disabled,
  nextDay,
  onHour,
  onMinute,
}: {
  label: string;
  hour: number;
  minute: number;
  disabled: boolean;
  nextDay?: boolean;
  onHour(value: number): void;
  onMinute(value: number): void;
}) {
  return (
    <div className="output-time-field" role="group" aria-label={label}>
      <div className="output-time-label">
        {label}
        {nextDay && <span className="output-next-day">{t('settings.output.nextDay')}</span>}
      </div>
      <div className="output-time-picker">
        <UiSelect
          appearance="compact"
          label={t('settings.output.hour', { field: label })}
          value={String(hour)}
          options={hours}
          disabled={disabled}
          onChange={(value) => onHour(Number(value))}
        />
        <span aria-hidden="true">:</span>
        <UiSelect
          appearance="compact"
          label={t('settings.output.minute', { field: label })}
          value={String(minute)}
          options={minutes}
          disabled={disabled}
          onChange={(value) => onMinute(Number(value))}
        />
      </div>
    </div>
  );
}

export function OutputRulesSettings() {
  const [settings, setSettings] = useState<OutputSettings>();
  const [invalidHours, setInvalidHours] = useState<QuietHours>();
  const [models, setModels] = useState<OutputReviewModelOption[]>([]);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveUnconfirmed, setSaveUnconfirmed] = useState(false);
  const needsRefresh = useRef(false);
  useEffect(() => {
    let active = true;
    setCatalogFailed(false);
    client.outputReviewModels().then(
      (value) => {
        if (active) {
          setModels(value.options);
          setCatalogFailed(value.incomplete);
        }
      },
      () => {
        if (active) setCatalogFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [catalogAttempt]);
  useEffect(() => {
    let active = true;
    setLoadFailed(false);
    async function load() {
      if (pendingWrite && pendingWrite.identity === desktopIdentity())
        await Promise.allSettled([pendingWrite.request]);
      if (!active) return;
      try {
        const value = await client.outputSettings();
        if (active) setSettings(value);
      } catch {
        if (active) setLoadFailed(true);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [attempt]);
  if (loadFailed)
    return (
      <div role="alert">
        {t('settings.output.loadFailed')}{' '}
        <button className="pill" onClick={() => setAttempt(attempt + 1)}>
          {t('settings.connections.retry')}
        </button>
      </div>
    );
  if (!settings) return <LoadingLabel>{t('settings.memory.loading')}</LoadingLabel>;
  const quiet = invalidHours ?? quietHours(settings);
  const start = quiet.quietStart * 60 + quiet.quietStartMinute;
  const end = quiet.quietEnd * 60 + quiet.quietEndMinute;
  const modelKey = outputReviewModelKey(settings.reviewModel);
  const modelChoices = models.map(({ selection, label }) => ({
    value: outputReviewModelKey(selection),
    label,
  }));
  if (settings.reviewModel && !modelChoices.some((item) => item.value === modelKey))
    modelChoices.push({ value: modelKey, label: settings.reviewModel.model });
  const cooldownChoices = cooldownPresets.includes(settings.cooldownMinutes)
    ? cooldownPresets
    : [...cooldownPresets, settings.cooldownMinutes].sort((a, b) => a - b);

  async function apply(change: Partial<OutputSettings>) {
    setSettings((current) => current && { ...current, ...change });
    setSaveUnconfirmed(false);
    const identity = desktopIdentity();
    const write = () => {
      if (identity !== desktopIdentity()) throw new Error('identity_changed');
      return client.saveOutputSettings(change);
    };
    // Ordered writes let the pickers stay responsive while earlier changes are in flight.
    const request =
      pendingWrite && pendingWrite.identity === identity
        ? pendingWrite.request.then(write, write)
        : write();
    pendingWrite = { identity, request };
    try {
      const confirmed = await request;
      if (pendingWrite?.request === request) setSettings(confirmed);
    } catch {
      needsRefresh.current = true;
    } finally {
      if (pendingWrite?.request === request) {
        pendingWrite = undefined;
        if (needsRefresh.current) {
          needsRefresh.current = false;
          setSaveUnconfirmed(true);
          setSettings(undefined);
          setAttempt((current) => current + 1);
        }
      }
    }
  }
  function changeQuiet(change: Partial<QuietHours>) {
    const next = { ...quiet, ...change };
    if (
      next.quietEnabled &&
      next.quietStart === next.quietEnd &&
      next.quietStartMinute === next.quietEndMinute
    ) {
      setInvalidHours(next);
      return;
    }
    setInvalidHours(undefined);
    void apply(next);
  }
  return (
    <div className="output-rules-settings grouped-settings">
      <section className="settings-group output-quiet">
        <div className="output-rule-row">
          <div className="output-rule-copy">
            <h3>
              <Icon name="moon" />
              {t('settings.output.quiet')}
            </h3>
            <p id="output-quiet-hint">{t('settings.output.hint')}</p>
          </div>
          <div className="output-toggle-control">
            <span>
              {t(quiet.quietEnabled ? 'settings.output.enabled' : 'settings.output.disabled')}
            </span>
            <button
              type="button"
              className="output-switch"
              role="switch"
              aria-label={t('settings.output.quiet')}
              aria-checked={quiet.quietEnabled}
              aria-describedby="output-quiet-hint"
              onClick={() => changeQuiet({ quietEnabled: !quiet.quietEnabled })}
            >
              <span />
            </button>
          </div>
        </div>
        <div className="output-rule-row output-schedule">
          <p className="output-zone">{t('settings.output.zone')}</p>
          <div className="output-quiet-times">
            <TimePicker
              label={t('settings.output.start')}
              hour={quiet.quietStart}
              minute={quiet.quietStartMinute}
              disabled={!quiet.quietEnabled}
              onHour={(quietStart) => changeQuiet({ quietStart })}
              onMinute={(quietStartMinute) => changeQuiet({ quietStartMinute })}
            />
            <span className="output-time-separator" aria-hidden="true">
              —
            </span>
            <TimePicker
              label={t('settings.output.end')}
              hour={quiet.quietEnd}
              minute={quiet.quietEndMinute}
              nextDay={quiet.quietEnabled && end < start}
              disabled={!quiet.quietEnabled}
              onHour={(quietEnd) => changeQuiet({ quietEnd })}
              onMinute={(quietEndMinute) => changeQuiet({ quietEndMinute })}
            />
          </div>
          {invalidHours && (
            <p className="output-rule-error" role="alert">
              {t('settings.output.invalid')}
            </p>
          )}
        </div>
      </section>
      <div className="settings-group">
        <section className="output-rule-row output-cooldown">
          <div className="output-rule-copy">
            <h3>
              <Icon name="clock" />
              {t('settings.output.cooldown')}
            </h3>
            <p>{t('settings.output.cooldownHint')}</p>
          </div>
          <div className="output-rule-controls">
            <UiSelect
              appearance="compact"
              label={t('settings.output.cooldown')}
              value={String(settings.cooldownMinutes)}
              options={cooldownChoices.map((minutes) => ({
                value: String(minutes),
                label:
                  minutes === 0
                    ? t('settings.output.noCooldown')
                    : t('settings.output.minutes', { minutes }),
              }))}
              onChange={(value) => void apply({ cooldownMinutes: Number(value) })}
            />
          </div>
        </section>
        <section className="output-rule-row output-cooldown">
          <div className="output-rule-copy">
            <h3>
              <Icon name="computer" />
              {t('settings.output.reviewModel')}
            </h3>
            <p>{t('settings.output.reviewModelHint')}</p>
          </div>
          <div className="output-rule-controls">
            <UiSelect
              appearance="compact"
              label={t('settings.output.reviewModel')}
              value={modelKey}
              options={[{ value: 'auto', label: t('settings.output.autoModel') }, ...modelChoices]}
              onChange={(key) =>
                void apply({
                  reviewModel:
                    models.find((item) => outputReviewModelKey(item.selection) === key)
                      ?.selection ?? null,
                })
              }
            />
            {catalogFailed && (
              <span role="alert">
                {t('settings.output.modelsFailed')}{' '}
                <button
                  type="button"
                  className="pill"
                  onClick={() => setCatalogAttempt(catalogAttempt + 1)}
                >
                  {t('settings.connections.retry')}
                </button>
              </span>
            )}
          </div>
        </section>
      </div>
      {saveUnconfirmed && (
        <p className="output-rule-error" role="alert">
          {t('settings.output.changeUnconfirmed')}
        </p>
      )}
    </div>
  );
}
