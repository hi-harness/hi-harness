import { FeedbackToast } from '../../ui/result-toast.js';
import { useEffect, useId, useRef, useState } from 'react';
import { I18nProvider } from '@heroui/react/rac';
import {
  defaultOutputQuietHours,
  outputReviewModelKey,
  type OutputReviewModelOption,
  type OutputSettings,
} from '@hh/contracts';
import { desktopIdentity } from '../../host/account-client.js';
import { client } from '../../host/chat-client.js';
import { UiSelect } from '../../ui/ui-select.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { SettingsFormGroup, SettingsFormRow } from './settings-form-row.js';
import { SettingsTimeSelect } from './settings-time-select.js';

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
  const quietErrorId = useId();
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
      <FeedbackToast
        tone="danger"
        timeout={0}
        action={{
          children: t('settings.connections.retry'),
          onPress: () => setAttempt(attempt + 1),
        }}
      >
        {t('settings.output.loadFailed')}
      </FeedbackToast>
    );
  if (!settings) return <LoadingLabel>{t('settings.memory.loading')}</LoadingLabel>;
  const quiet = invalidHours ?? quietHours(settings);
  const start = quiet.quietStart * 60 + quiet.quietStartMinute;
  const end = quiet.quietEnd * 60 + quiet.quietEndMinute;
  const quietHoursAreDefault =
    start === defaultOutputQuietHours.quietStart * 60 + defaultOutputQuietHours.quietStartMinute &&
    end === defaultOutputQuietHours.quietEnd * 60 + defaultOutputQuietHours.quietEndMinute;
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
    // Ordered writes let the controls stay responsive while earlier changes are in flight.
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
      <SettingsFormGroup>
        <SettingsFormRow
          label={t('settings.output.quiet')}
          description={<span id="output-quiet-hint">{t('settings.output.hint')}</span>}
          action={
            <UiSwitch
              aria-label={t('settings.output.quiet')}
              checked={quiet.quietEnabled}
              aria-describedby="output-quiet-hint"
              onClick={() => changeQuiet({ quietEnabled: !quiet.quietEnabled })}
            />
          }
        />
        <div className="output-schedule">
          <p className="output-zone">{t('settings.output.zone')}</p>
          <I18nProvider locale={desktopLanguage()}>
            <div className="output-quiet-times">
              <SettingsTimeSelect
                label={t('settings.output.start')}
                hour={quiet.quietStart}
                minute={quiet.quietStartMinute}
                disabled={!quiet.quietEnabled}
                errorId={invalidHours ? quietErrorId : undefined}
                onTime={(quietStart, quietStartMinute) =>
                  changeQuiet({ quietStart, quietStartMinute })
                }
              />
              <span className="output-time-separator" aria-hidden="true">
                —
              </span>
              <SettingsTimeSelect
                label={t('settings.output.end')}
                hour={quiet.quietEnd}
                minute={quiet.quietEndMinute}
                labelHint={
                  quiet.quietEnabled &&
                  end < start && (
                    <span className="output-next-day">{t('settings.output.nextDay')}</span>
                  )
                }
                disabled={!quiet.quietEnabled}
                errorId={invalidHours ? quietErrorId : undefined}
                onTime={(quietEnd, quietEndMinute) => changeQuiet({ quietEnd, quietEndMinute })}
              />
            </div>
          </I18nProvider>
          <button
            type="button"
            className="settings-row-action output-reset-hours"
            disabled={quietHoursAreDefault}
            onClick={() => changeQuiet(defaultOutputQuietHours)}
          >
            {t('settings.output.resetHours')}
          </button>
          {invalidHours && (
            <FeedbackToast tone="danger" id={quietErrorId}>
              {t('settings.output.invalid')}
            </FeedbackToast>
          )}
        </div>
      </SettingsFormGroup>
      <SettingsFormGroup>
        <SettingsFormRow
          className="output-cooldown"
          label={t('settings.output.cooldown')}
          description={t('settings.output.cooldownHint')}
          action={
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
          }
        />
        <SettingsFormRow
          className="output-cooldown"
          label={t('settings.output.reviewModel')}
          description={t('settings.output.reviewModelHint')}
          action={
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
          }
        >
          {catalogFailed && (
            <FeedbackToast
              tone="danger"
              timeout={0}
              action={{
                children: t('settings.connections.retry'),
                onPress: () => setCatalogAttempt(catalogAttempt + 1),
              }}
            >
              {t('settings.output.modelsFailed')}
            </FeedbackToast>
          )}
        </SettingsFormRow>
      </SettingsFormGroup>
      {saveUnconfirmed && (
        <FeedbackToast tone="danger">{t('settings.output.changeUnconfirmed')}</FeedbackToast>
      )}
    </div>
  );
}
