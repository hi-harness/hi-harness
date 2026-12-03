import { Input } from '@heroui/react/input';
import { OverlayPresence } from '../../../ui/overlay-presence.js';
import { windowsHost } from '../../../host/desktop-bridge.js';
import { hasChatGptLogin } from '../../../host/account-client.js';
import { SetupModelCard } from '../../onboarding/setup-model-card.js';
import { OllamaDecisionFields } from './ollama-decision-fields.js';
import { hasSetup } from '../../../app/desktop-presentation.js';
import { desktopLanguage, t } from '../../../i18n/locale.js';
import { LoadingLabel } from '../../../ui/loading.js';
import { useEffect, useState } from 'react';
import type {
  DecisionModelConfiguration,
  DesktopDecisionContribution,
  SaveDecisionModelConfiguration,
} from '@hh/contracts';
import { client } from '../../../host/chat-client.js';
import { UiSelect } from '../../../ui/ui-select.js';
import { SettingsFieldGroup } from '../settings-field-group.js';
import { SettingsFormDialog } from '../settings-form-dialog.js';
import { FeedbackToast, useResultToast } from '../../../ui/result-toast.js';

function failure(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  return code === 'conflict'
    ? t('settings.decisionSettings.theConfigurationChangedReopenModel')
    : code === 'unauthenticated'
      ? t('settings.decisionSettings.signInAgainToConfigure')
      : code === 'invalid_request'
        ? t('settings.decisionSettings.checkTheServiceUrlModel')
        : t('settings.decisionSettings.theActionDidNotComplete');
}
function testFailure(result: { reason?: string; httpStatus?: number }, account: boolean) {
  if (result.httpStatus === 401)
    return account
      ? t('settings.decisionSettings.thisAccountCouldNotAuthorize')
      : t('settings.decisionSettings.theApiKeyIsInvalid');
  if (result.httpStatus === 403)
    return t('settings.decisionSettings.theCurrentCredentialLacksAccess');
  if (result.httpStatus === 402 || result.httpStatus === 429)
    return t('settings.decisionSettings.rateLimitOrQuotaReached');
  if (result.reason === 'timeout' || result.reason === 'connection_error')
    return t('settings.decisionSettings.connectionFailedCheckYourNetwork');
  if (result.reason === 'invalid_response')
    return t('settings.decisionSettings.theResponseFormatIsIncompatible');
  return t('settings.decisionSettings.theDecisionServiceIsUnavailable');
}

function providerLabel(provider: string, selected?: DesktopDecisionContribution) {
  return provider === 'deployment'
    ? t('settings.decisionSettings.deployment')
    : (selected?.labels?.[desktopLanguage()] ?? selected?.label ?? provider);
}

export function DecisionSettingsPanel({ onboarding = false }: { onboarding?: boolean } = {}) {
  const [saved, setSaved] = useState<DecisionModelConfiguration>();
  const [providers, setProviders] = useState<readonly DesktopDecisionContribution[]>([]);
  const [chatGpt, setChatGpt] = useState(false);
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const { showToast, toast } = useResultToast();

  async function refresh() {
    setLoading(true);
    setError('');
    try {
      const [value, items, loggedIn] = await Promise.all([
        client.decisionSettings(),
        client.decisionProviders(),
        client
          .codexInstallation(true)
          .then((status) => !['unknown', 'signedOut'].includes(status.loginStatus))
          .catch(() => (windowsHost() ? hasChatGptLogin().catch(() => false) : false)),
      ]);
      setChatGpt(loggedIn);
      setProviders(items);
      setSaved(value);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);

  const selected = providers.find((p) => p.providerId === saved?.provider);
  const deployment = saved?.provider === 'deployment';
  const account = selected?.authentication === 'account';
  const empty = t('settings.decisionSettings.unconfigured');
  const inherited = t('settings.decisionSettings.deployment');
  const title = t('settings.decisionSettings.eventDecisionModel');
  const recommended =
    providers.find((p) => p.providerId === (chatGpt ? 'openai-decisions' : 'jev')) ??
    providers.find((p) => p.providerId === (chatGpt ? 'jev' : 'openai-decisions'));
  const initialProvider = saved?.inherited && !saved.enabled ? recommended : undefined;
  const description = t('settings.decisionSettings.decideWhetherNewMessagesNeed');
  const content = (
    <>
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {!saved &&
        (loading ? (
          <LoadingLabel>{t('settings.decisionSettings.loadingDecisionSettings')}</LoadingLabel>
        ) : (
          <button type="button" className="pill" onClick={() => void refresh()}>
            {t('settings.decisionSettings.reload')}
          </button>
        ))}
      {!onboarding && saved && (
        <dl className="model-configuration-summary">
          <dt>{t('settings.decisionSettings.decisionService')}</dt>
          <dd>
            {initialProvider
              ? providerLabel(initialProvider.providerId, initialProvider)
              : providerLabel(saved.provider, selected)}
            <span className="decision-state">
              {t(
                saved.enabled
                  ? 'settings.decisionSettings.enabled'
                  : saved.revision === null
                    ? 'settings.decisionSettings.unconfigured'
                    : 'settings.decisionSettings.disabled',
              )}
            </span>
          </dd>
          <dt>{t('settings.decisionSettings.decisionModel')}</dt>
          <dd>
            {initialProvider?.defaultModel ||
              saved.model ||
              (deployment
                ? inherited
                : selected?.modelOptional || account
                  ? t('settings.decisionSettings.serviceDefault')
                  : empty)}
          </dd>
          <dt>{t('settings.decisionSettings.endpoint')}</dt>
          <dd>
            {(initialProvider ? initialProvider.defaultEndpoint : saved.endpoint) ||
              (deployment
                ? inherited
                : account
                  ? t('settings.decisionSettings.managedEndpoint')
                  : empty)}
          </dd>
          {selected?.authentication !== 'none' && (
            <>
              {' '}
              <dt>{t('settings.decisionSettings.apiKey')}</dt>
              <dd>
                {deployment
                  ? inherited
                  : account
                    ? t('settings.decisionSettings.accountAuth')
                    : t(
                        saved.hasApiKey
                          ? 'settings.decisionSettings.configured'
                          : 'settings.decisionSettings.unconfigured',
                      )}
              </dd>
            </>
          )}
        </dl>
      )}
      <OverlayPresence>
        {editing && saved && (
          <DecisionSettingsEditor
            saved={saved}
            initialProvider={initialProvider}
            providers={providers}
            onClose={(reload) => {
              setEditing(false);
              if (reload) void refresh();
            }}
            onSaved={(value) => {
              setSaved(value);
              setEditing(false);
              if (!onboarding) showToast(t('settings.decisionSettings.savedTheNextEventWill'));
            }}
          />
        )}
      </OverlayPresence>
      {toast}
    </>
  );
  return onboarding ? (
    <section className="setup-decision-model" aria-label={title}>
      <SetupModelCard
        title={title}
        description={description}
        provider={
          initialProvider
            ? providerLabel(initialProvider.providerId, initialProvider)
            : saved && providerLabel(saved.provider, selected)
        }
        model={initialProvider?.defaultModel || saved?.model}
        ready={Boolean(
          saved?.enabled && (deployment || (selected && (account || saved.hasApiKey))),
        )}
        onClick={() => {
          if (saved) setEditing(true);
          else void refresh();
        }}
      />
      {content}
    </section>
  ) : (
    <SettingsFieldGroup
      title={title}
      description={description}
      cardClassName="decision-model-settings"
      headingInside
      actions={
        saved && (
          <button
            type="button"
            className="pill primary"
            aria-haspopup="dialog"
            disabled={loading}
            onClick={() => setEditing(true)}
          >
            {t(
              saved.enabled || saved.revision !== null
                ? 'settings.modelSettings.edit'
                : 'settings.decisionSettings.configure',
            )}
          </button>
        )
      }
    >
      {content}
    </SettingsFieldGroup>
  );
}

function DecisionSettingsEditor({
  saved,
  initialProvider,
  providers,
  onSaved,
  onClose,
}: {
  saved: DecisionModelConfiguration;
  initialProvider: DesktopDecisionContribution | undefined;
  providers: readonly DesktopDecisionContribution[];
  onSaved(value: DecisionModelConfiguration): void;
  onClose(reload: boolean): void;
}) {
  const [draft, setDraft] = useState<SaveDecisionModelConfiguration>({
    enabled: true,
    provider: initialProvider?.providerId ?? saved.provider,
    model: initialProvider?.defaultModel ?? saved.model,
    endpoint: initialProvider ? (initialProvider.defaultEndpoint ?? '') : saved.endpoint,
    expectedRevision: saved.revision,
  });
  const [key, setKey] = useState('');
  const [editingKey, setEditingKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(false);
  const { showToast, toast } = useResultToast();
  const selected = providers.find((p) => p.providerId === draft.provider);
  const account = selected?.authentication === 'account';
  const [modelReady, setModelReady] = useState(false);
  const ollama = selected?.providerId === 'ollama';
  const deployment = draft.provider === 'deployment';
  const needsKey = selected?.authentication === 'token' && !deployment;
  const useSavedKey =
    saved.hasApiKey &&
    saved.provider === draft.provider &&
    saved.endpoint === draft.endpoint &&
    !editingKey;

  function update(value: Partial<SaveDecisionModelConfiguration>) {
    setDraft((current) => ({ ...current, ...value }));
    setError('');
  }
  async function submit(test: boolean) {
    if (needsKey && !useSavedKey && !key.trim()) {
      setError(t('settings.decisionSettings.enterAnApiKey'));
      return;
    }
    if (busy) return;
    setTesting(test);
    setBusy(true);
    setError('');
    const input = {
      ...draft,
      ...(needsKey && !useSavedKey ? { apiKey: key.trim() } : {}),
    };
    try {
      if (test) {
        const result = await client.testDecisionSettings(input);
        if (result.ok)
          showToast(t('settings.decisionSettings.connectedTheDecisionServiceReturned'));
        else {
          if (
            hasSetup(selected?.loginProviderId) &&
            (result.httpStatus === 401 || result.httpStatus === 403)
          )
            window.dispatchEvent(new Event('hh-verify-provider-session'));
          setError(
            ollama &&
              (result.httpStatus === 400 ||
                result.httpStatus === 404 ||
                result.reason === 'invalid_response')
              ? t('settings.ollama.verifyFailed')
              : testFailure(result, Boolean(account)),
          );
        }
      } else onSaved(await client.saveDecisionSettings(input));
    } catch (cause) {
      if (!test || (cause instanceof Error && cause.message === 'conflict')) setReload(true);
      setError(
        ollama && cause instanceof Error && cause.message !== 'conflict'
          ? t('settings.ollama.verifyFailed')
          : failure(cause),
      );
    } finally {
      setTesting(false);
      setBusy(false);
    }
  }
  return (
    <SettingsFormDialog
      title={t('settings.decisionSettings.eventDecisionModel')}
      onClose={() => onClose(reload)}
      onSubmit={() => submit(false)}
      submitLabel={t(ollama ? 'settings.ollama.enable' : 'desktop.action.save')}
      busy={busy}
      submitDisabled={!selected || (ollama && !modelReady)}
    >
      <p>{t('settings.decisionSettings.decideWhetherNewMessagesNeed')}</p>
      <UiSelect
        label={t('settings.decisionSettings.decisionService')}
        value={draft.provider}
        disabled={busy}
        options={providers.map((p) => ({
          value: p.providerId,
          label: providerLabel(p.providerId, p),
        }))}
        onChange={(provider) => {
          const p = providers.find((item) => item.providerId === provider)!;
          update({ provider, endpoint: p.defaultEndpoint ?? '', model: p.defaultModel });
          setKey('');
          setEditingKey(false);
        }}
      />
      {account ? (
        <p>{t('settings.decisionSettings.usesTheCurrentAccountAuthorization')}</p>
      ) : deployment ? (
        <p>{t('settings.decisionSettings.usesDeploymentSettingsSelectAnother')}</p>
      ) : ollama ? (
        <OllamaDecisionFields
          onReady={setModelReady}
          endpoint={draft.endpoint}
          model={draft.model}
          busy={busy}
          update={update}
        />
      ) : (
        <>
          {needsKey && (
            <label className="settings-form-field">
              <span className="settings-key-heading">
                {t('settings.decisionSettings.apiKey')}{' '}
                {draft.provider === 'openai-decisions' && (
                  <a
                    className="settings-key-link"
                    href="https://platform.openai.com/api-keys"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('setup.openAiKeyLink')}
                  </a>
                )}
              </span>
              <Input
                variant="secondary"
                type="password"
                autoComplete="off"
                value={useSavedKey ? '••••••••••••' : key}
                required={!useSavedKey}
                disabled={busy}
                placeholder={t('settings.decisionSettings.enterApiKey')}
                onFocus={(e) => {
                  if (useSavedKey) e.currentTarget.select();
                }}
                onChange={(e) => {
                  setKey(useSavedKey ? e.target.value.replaceAll('•', '') : e.target.value);
                  setEditingKey(true);
                  setError('');
                }}
              />
            </label>
          )}

          <label className="settings-form-field">
            {t('settings.decisionSettings.decisionModel')}
            <Input
              variant="secondary"
              value={draft.model}
              readOnly={draft.provider === 'openai-decisions'}
              required={!selected?.modelOptional}
              disabled={busy}
              onChange={(e) => update({ model: e.target.value })}
            />
          </label>
          <label className="settings-form-field">
            {t('settings.decisionSettings.endpoint')}
            <Input
              variant="secondary"
              type="url"
              value={draft.endpoint}
              required
              disabled={busy}
              onChange={(e) => {
                update({ endpoint: e.target.value });
                setKey('');
                setEditingKey(false);
              }}
            />
          </label>
        </>
      )}
      {!ollama && (
        <div className="decision-test">
          <button
            type="button"
            className="pill"
            disabled={busy || !selected}
            onClick={(event) => {
              if (event.currentTarget.form?.reportValidity()) void submit(true);
            }}
          >
            {testing ? (
              <LoadingLabel>{t('settings.decisionSettings.testing')}</LoadingLabel>
            ) : (
              t('settings.decisionSettings.testConnection')
            )}
          </button>
          <small>{t('settings.decisionSettings.testingSendsASyntheticExample')}</small>
        </div>
      )}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {toast}
    </SettingsFormDialog>
  );
}
