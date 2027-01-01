import { readInferenceCatalog, useModelScope } from '../models/use-model-settings.js';
import { capacity } from '../models/model-compatibility-badges.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { TextArea } from '@heroui/react/textarea';
import { Input } from '@heroui/react/input';
import { EmbeddingSettings } from './embedding-settings.js';
import { isMissingMemorySettings, MemorySettingsLoadError } from './memory-settings-load.js';
import { t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useState } from 'react';
import type {
  MemoryDirectGenerationConfig,
  MemoryGenerationModelSelection,
} from '@hi-harness/client-sdk';
import { client, memoryClient } from '../../host/chat-client.js';
import { graphSettingsChanged } from './memory-panel.js';
import { SettingsFieldGroup } from '../settings/settings-field-group.js';
import { UiSelect } from '../../ui/ui-select.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import type {
  MemoryGenerationSettings,
  MemoryGraphModelSelection,
  MemoryServiceStatus,
  RuntimeModel,
} from '@hi-harness/contracts';

const protocols = () =>
  [
    ['openai', t('settings.memorySettings.openaiCompatible')],
    ['anthropic', 'Anthropic'],
    ['google', 'Google'],
  ] as const satisfies readonly (readonly [string, string])[];

/** 表单草稿：可选字段允许显式 undefined，便于受控输入。 */
interface DirectDraft {
  endpoint: string;
  model: string;
  protocol: 'openai' | 'anthropic' | 'google';
  apiKey?: string | undefined;
}

/** 模型列表里的一条可选项：profile + model。 */
interface ProfileModelOption {
  key: string;
  label: string;
  profileId: string;
  model?: string;
  provider?: string;
  accountProviderId?: string;
  configurationId?: string;
  contextWindow?: number | undefined;
}

/**
 * 设置-记忆：配置记忆生成模型与生成偏好，不再复刻记忆库浏览页面。
 * 模型来源：Runtime 模型列表、
 * 模型设置中保存的配置、或直连 HTTP 接口（OpenAI / Anthropic / Google 协议）。
 */
function modelLabel(name: string) {
  const label = name.replace(/ · (?:Codex|Pi)$/i, '');
  return ['luna', 'gpt-6-luna', 'gpt-6 luna', 'openai/codex-gpt-6-luna-medium'].includes(
    label.toLowerCase(),
  )
    ? 'Luna'
    : label;
}

function selectionKey(
  profile: MemoryGenerationSettings['profileModel'],
  model: MemoryGenerationSettings['model'],
  options: ProfileModelOption[],
): string | undefined {
  if (profile)
    return (
      options.find(
        (option) =>
          option.profileId === profile.profileId &&
          !option.accountProviderId &&
          !option.configurationId &&
          (!option.model ||
            (option.model === profile.model && option.provider === profile.provider)),
      )?.key ?? 'unavailable'
    );
  if (model)
    return (
      model.configurationId ?? JSON.stringify(['account', model.accountProviderId, model.model])
    );
  return undefined;
}

export async function memoryModelOptions(
  api: Pick<typeof client, 'models' | 'profiles' | 'modelProviders' | 'providerModels'> = client,
  read = readInferenceCatalog,
) {
  const options = new Map<string, ProfileModelOption>();
  const failed = () => {
    incomplete = true;
    return [];
  };
  let incomplete = false;
  const [catalog, accounts, profiles] = await Promise.all([
    read().catch(() => {
      incomplete = true;
      return undefined;
    }),
    api.modelProviders().catch(failed),
    api.profiles().catch(failed),
  ]);
  const unsupported = new Set(
    accounts.filter((p) => p.inferenceSupported === false).map((p) => p.id),
  );
  const account = (id: string, model: RuntimeModel) => {
    if (model.available === false) return;
    const key = JSON.stringify(['account', id, model.id]);
    if (!options.has(key))
      options.set(key, {
        key,
        profileId: '',
        model: model.id,
        accountProviderId: id,
        label: modelLabel(model.name),
        contextWindow: model.contextWindow,
      });
  };
  for (const provider of accounts) {
    if (unsupported.has(provider.id)) continue;
    for (const entry of await api.providerModels(provider.id).catch(failed))
      account(provider.id, entry);
  }
  // The service accepts only native Codex entries for profile-backed memory inference.
  for (const profile of profiles) {
    if (profile.availability !== 'ready' || profile.kind !== 'codex') continue;
    for (const model of await api.models(profile.profileId).catch(failed)) {
      if (model.available === false || model.configurationId) continue;
      if (model.accountProviderId) {
        if (!unsupported.has(model.accountProviderId)) account(model.accountProviderId, model);
        continue;
      }
      if (model.source !== 'native') continue;
      const key = JSON.stringify(['runtime', profile.profileId, model.id, model.provider]);
      options.set(key, {
        key,
        label: modelLabel(model.name),
        profileId: profile.profileId,
        model: model.id,
        contextWindow: model.contextWindow,
        ...(model.provider && { provider: model.provider }),
      });
    }
  }
  for (const item of catalog?.items ?? []) {
    options.set(item.id, {
      key: item.id,
      configurationId: item.id,
      profileId: '',
      model: item.model,
      label: modelLabel(item.model),
      contextWindow: item.contextWindow ?? item.metadataOverrides?.contextWindow,
    });
  }
  for (const provider of catalog?.providers ?? []) {
    for (const item of provider.models) {
      if (item.enabled)
        options.set(item.id, {
          key: item.id,
          configurationId: item.id,
          profileId: '',
          model: item.model,
          label: provider.name + ' · ' + item.name,
          contextWindow: item.resolvedMetadata?.contextWindow,
        });
    }
  }
  return { options: [...options.values()], incomplete };
}

export function MemorySettingsPage() {
  const scope = useModelScope();
  return <ScopedMemorySettings key={scope} />;
}

function ScopedMemorySettings() {
  const [profileModel, setProfileModel] = useState<{
    profileId: string;
    model?: string;
    provider?: string;
  } | null>(null);
  const [model, setModel] = useState<MemoryGenerationModelSelection | null>(null);
  const [direct, setDirect] = useState<MemoryGenerationSettings['direct']>();
  const [effective, setEffective] = useState<string>();
  const [defaultModel, setDefaultModel] = useState<string>();
  const [graphModel, setGraphModel] = useState<MemoryGraphModelSelection | null>();
  const [recallModel, setRecallModel] = useState<MemoryGenerationSettings['recallModel']>();
  const [graphRevision, setGraphRevision] = useState(0);
  const [expandedDirect, setExpandedDirect] = useState(false);
  const [profileOptions, setProfileOptions] = useState<ProfileModelOption[]>([]);
  const [incomplete, setIncomplete] = useState(false);
  const [status, setStatus] = useState<'loading' | 'ready' | 'saving' | 'error'>('loading');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState<DirectDraft>({
    endpoint: '',
    model: '',
    protocol: 'openai',
  });
  const [headersText, setHeadersText] = useState('');

  useEffect(() => {
    let active = true;
    void memoryModelOptions().then(({ options, incomplete }) => {
      if (!active) return;
      setProfileOptions(options);
      setIncomplete(incomplete);
    });
    void client
      .memoryGenerationConfig()
      .then((config) => {
        if (!active) return;
        setProfileModel(config.profileModel ?? null);
        setModel(config.model);
        setEffective(config.effectiveModel);
        setDefaultModel(config.defaultModel);
        setGraphModel(config.graphModel);
        setRecallModel(config.recallModel);
        setDirect(config.direct);
        if (config.direct) {
          setExpandedDirect(true);
          setDraft({
            endpoint: config.direct.endpoint,
            model: config.direct.model,
            protocol: config.direct.protocol ?? 'openai',
          });
        }
        setStatus('ready');
      })
      .catch((failure: unknown) => {
        if (!active) return;
        setError(
          failure instanceof Error ? failure.message : t('settings.memorySettings.couldNotLoad'),
        );
        setStatus('error');
      });
    return () => {
      active = false;
    };
  }, []);

  const save = async (next: {
    profileModel?: { profileId: string; model?: string; provider?: string } | null;
    model?: MemoryGenerationModelSelection | null;
    direct?: MemoryDirectGenerationConfig;
  }) => {
    setStatus('saving');
    setError('');
    setNotice('');
    try {
      const saved = await client.saveMemoryGenerationConfig({
        profileModel: next.profileModel ?? null,
        model: next.model ?? null,
        ...(next.direct ? { direct: next.direct } : {}),
      });
      setProfileModel(saved.profileModel ?? null);
      setModel(saved.model);
      setEffective(saved.effectiveModel);
      setDefaultModel(saved.defaultModel);
      setGraphModel(saved.graphModel);
      setGraphRevision((value) => value + 1);
      setDirect(saved.direct);
      setExpandedDirect(Boolean(saved.direct));
      setDraft((value) => ({
        endpoint: value.endpoint,
        model: value.model,
        protocol: value.protocol,
      }));
      setHeadersText('');
      setNotice(t('settings.memorySettings.savedFutureGenerationTasksWill'));
      setStatus('ready');
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : '';
      setError(
        code === 'unauthenticated'
          ? t('settings.memorySettings.signInToTheAccount')
          : code === 'forbidden'
            ? t('settings.memorySettings.thisAccountCannotUseThe')
            : t('settings.memorySettings.couldNotConfirmThatMemory'),
      );
      setStatus('error');
    }
  };

  function modelSelection(value: string): MemoryGraphModelSelection | undefined {
    const profile = profileOptions.find((option) => option.key === value);
    if (profile?.configurationId && profile.model)
      return { model: { model: profile.model, configurationId: profile.configurationId } };
    if (profile?.accountProviderId && profile.model)
      return { model: { model: profile.model, accountProviderId: profile.accountProviderId } };
    if (profile)
      return {
        profileModel: {
          profileId: profile.profileId,
          ...(profile.model ? { model: profile.model } : {}),
          ...(profile.provider ? { provider: profile.provider } : {}),
        },
      };
    return undefined;
  }

  async function select(value: string) {
    if (value === 'follow') return save({});
    const selection = modelSelection(value);
    if (selection) await save(selection);
  }

  async function saveDirect() {
    const lines = headersText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.some((line) => line.indexOf(':') <= 0)) {
      setError(t('settings.memorySettings.enterExtraHeadersAsHeader'));
      return;
    }
    const headers = Object.fromEntries(
      lines.map((line) => {
        const index = line.indexOf(':');
        return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
      }),
    );
    await save({ model: null, direct: { ...draft, ...(lines.length ? { headers } : {}) } });
  }

  const savedKey =
    selectionKey(profileModel, model, profileOptions) ?? (direct ? 'direct' : 'follow');
  const resolvedDefault = defaultModel ?? (savedKey === 'follow' ? effective : undefined);
  const modelOptions = [
    ...profileOptions.map(({ key, label, contextWindow }) => ({
      value: key,
      label: label + ' · ' + t('providers.contextWindow') + ' ' + capacity(contextWindow),
    })),
  ];
  const options = [
    {
      value: 'follow',
      label: resolvedDefault
        ? t('settings.memorySettings.defaultWithModel', { model: modelLabel(resolvedDefault) })
        : t('settings.memorySettings.defaultModel'),
    },
    ...modelOptions,
    ...(direct ? [{ value: 'direct', label: direct.model }] : []),
  ];
  if (!options.some((option) => option.value === savedKey))
    options.push({
      value: savedKey,
      label:
        effective || model?.model || profileModel?.model
          ? modelLabel(effective ?? model?.model ?? profileModel!.model!)
          : t('settings.memorySettings.currentModelUnavailable'),
    });
  let retainingCredentials = false;
  try {
    retainingCredentials =
      direct?.endpoint === new URL(draft.endpoint).href &&
      (direct?.protocol ?? 'openai') === draft.protocol;
  } catch {
    // An incomplete address has no saved credentials to preserve.
  }

  return (
    <section
      className="page memory-settings-page grouped-settings"
      aria-label={t('settings.memorySettings.memorySettings')}
    >
      <SettingsFieldGroup
        title={t('settings.memorySettings.memoryGeneration')}
        cardClassName="memory-settings"
      >
        <div className="memory-settings-row">
          <UiSelect
            label={t('settings.memorySettings.memoryGenerationModel')}
            value={savedKey}
            options={options}
            disabled={status === 'loading' || status === 'saving'}
            onChange={(value) => void select(value)}
          />
        </div>
        {incomplete && <FeedbackToast tone="danger">{t('providers.catalogFailed')}</FeedbackToast>}
        {status !== 'loading' && (
          <details
            className="memory-advanced"
            open={expandedDirect}
            onToggle={(event) => setExpandedDirect(event.currentTarget.open)}
          >
            <summary>{t('settings.memorySettings.advancedEndpoint')}</summary>
            <div className="memory-settings-direct">
              <UiSelect
                label={t('settings.memorySettings.protocol')}
                accessibleLabel={t('settings.memorySettings.apiProtocol')}
                value={draft.protocol}
                options={protocols().map(([value, label]) => ({ value, label }))}
                onChange={(protocol) =>
                  setDraft({ ...draft, protocol: protocol as DirectDraft['protocol'] })
                }
              />
              <label className="memory-settings-field">
                {t('settings.memorySettings.endpoint')}
                <Input
                  variant="secondary"
                  value={draft.endpoint}
                  placeholder="https://…/v1/chat/completions"
                  aria-label={t('settings.memorySettings.memoryGenerationEndpoint')}
                  onChange={(event) => setDraft({ ...draft, endpoint: event.target.value })}
                />
              </label>
              <label className="memory-settings-field">
                {t('settings.memorySettings.model')}
                <Input
                  variant="secondary"
                  value={draft.model}
                  placeholder={t('settings.memorySettings.modelExample')}
                  aria-label={t('settings.memorySettings.memoryGenerationModelId')}
                  onChange={(event) => setDraft({ ...draft, model: event.target.value })}
                />
              </label>
              <label className="memory-settings-field">
                {t('settings.memorySettings.credentialOptional')}
                <Input
                  variant="secondary"
                  type="password"
                  autoComplete="off"
                  {...(retainingCredentials && direct?.hasApiKey
                    ? { placeholder: t('settings.memorySettings.leaveBlankToKeepThe') }
                    : {})}
                  value={draft.apiKey ?? ''}
                  aria-label={t('settings.memorySettings.memoryGenerationApiCredential')}
                  onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
                />
              </label>
              <label className="memory-settings-field">
                {t('settings.memorySettings.extraRequestHeadersOneHeader')}
                <TextArea
                  variant="secondary"
                  placeholder={
                    retainingCredentials && direct?.hasExtraHeaders
                      ? t('settings.memorySettings.leaveBlankToKeepExisting')
                      : undefined
                  }
                  value={headersText}
                  rows={4}
                  aria-label={t('settings.memorySettings.extraHeadersForTheMemory')}
                  onChange={(event) => setHeadersText(event.target.value)}
                />
              </label>
              <div className="memory-settings-actions">
                <button
                  type="button"
                  disabled={status === 'saving' || !draft.endpoint || !draft.model}
                  onClick={() => void saveDirect()}
                >
                  {status === 'saving' ? (
                    <LoadingLabel>{t('settings.memorySettings.saving')}</LoadingLabel>
                  ) : (
                    t('settings.memorySettings.saveDirectConnection')
                  )}
                </button>
                <button
                  type="button"
                  disabled={status === 'saving'}
                  onClick={() => {
                    if (direct) void save({ profileModel: null, model: null });
                    else setExpandedDirect(false);
                  }}
                >
                  {direct
                    ? t('settings.memorySettings.removeDirectConnection')
                    : t('settings.memorySettings.cancel')}
                </button>
              </div>
            </div>
          </details>
        )}
        {status === 'saving' && (
          <p className="memory-settings-hint">{t('settings.memorySettings.saving')}</p>
        )}
        {notice && <FeedbackToast>{notice}</FeedbackToast>}
        {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      </SettingsFieldGroup>
      <GraphSettings
        options={modelOptions}
        value={
          graphModel
            ? (('profileModel' in graphModel
                ? selectionKey(graphModel.profileModel, null, profileOptions)
                : selectionKey(null, graphModel.model, profileOptions)) ?? 'unavailable')
            : 'follow'
        }
        revision={graphRevision}
        onModelChange={async (value) => {
          const selection = value === 'follow' ? null : modelSelection(value);
          if (selection === undefined) return;
          const saved = await client.saveMemoryGraphModel(selection);
          setGraphModel(saved.graphModel);
        }}
      />
      <EmbeddingSettings>
        {recallModel && <RecallModelSettings model={recallModel} onSaved={setRecallModel} />}
      </EmbeddingSettings>
    </section>
  );
}

function RecallModelSettings({
  model,
  onSaved,
}: {
  model: NonNullable<MemoryGenerationSettings['recallModel']>;
  onSaved(model: MemoryGenerationSettings['recallModel']): void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const displayName = (name: string) => (name === 'jev' ? 'JEV' : modelLabel(name));
  const options = [
    {
      value: 'follow',
      label: model.eventModel
        ? t('settings.memorySettings.recallFollowModel', { model: displayName(model.eventModel) })
        : t('settings.memorySettings.recallFollow'),
    },
    ...model.options.map(({ value, label }) => ({ value, label: displayName(label) })),
  ];
  if (model.provider && !options.some((option) => option.value === model.provider))
    options.push({
      value: model.provider,
      label: t('settings.memorySettings.currentModelUnavailable'),
    });

  async function save(value: string) {
    setSaving(true);
    setError(false);
    try {
      onSaved((await client.saveMemoryRecallModel(value === 'follow' ? null : value)).recallModel);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className="memory-settings-row">
        <UiSelect
          label={t('settings.memorySettings.recallModel')}
          fieldDescription={t('settings.memorySettings.recallModelHint')}
          value={model.provider ?? 'follow'}
          options={options}
          disabled={saving}
          onChange={(value) => void save(value)}
        />
      </div>
      {error && (
        <FeedbackToast tone="danger">
          {t('settings.memorySettings.recallModelSaveFailed')}
        </FeedbackToast>
      )}
    </>
  );
}

function GraphSettings({
  options,
  value,
  revision,
  onModelChange,
}: {
  options: readonly { value: string; label: string }[];
  value: string;
  revision: number;
  onModelChange(value: string): Promise<void>;
}) {
  const [graph, setGraph] = useState<MemoryServiceStatus['graph'] | null>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    void memoryClient.status().then(
      (status) => {
        if (!active) return;
        if (!status?.graph) {
          setLoadFailed(true);
          return;
        }
        setGraph(status.graph);
        setLoadFailed(false);
      },
      (failure: unknown) => {
        if (!active) return;
        if (isMissingMemorySettings(failure)) {
          setGraph(null);
          setLoadFailed(false);
        } else {
          setLoadFailed(true);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [refresh, revision]);

  async function update(save: () => Promise<unknown>) {
    setSaving(true);
    setError('');
    try {
      await save();
    } catch {
      setError(t('settings.memorySettings.theGraphChangeIsUnconfirmed'));
    } finally {
      setSaving(false);
      setRefresh((count) => count + 1);
      window.dispatchEvent(new Event(graphSettingsChanged));
    }
  }

  const deployment = graph?.modelSource === 'deployment';
  const choices = [
    { value: 'follow', label: t('settings.memorySettings.followGeneration') },
    ...options,
  ];
  const selected = deployment ? 'deployment' : value;
  if (!choices.some((option) => option.value === selected))
    choices.push({
      value: selected,
      label: graph?.model
        ? modelLabel(graph.model)
        : t('settings.memorySettings.currentModelUnavailable'),
    });
  const detail =
    graph?.configuredEnabled === false
      ? t('settings.memorySettings.graphOff')
      : graph?.model
        ? t('settings.memorySettings.currentModel', { model: modelLabel(graph.model) })
        : undefined;

  return (
    <SettingsFieldGroup
      title={t('settings.memorySettings.graphExtraction')}
      cardClassName="memory-settings"
    >
      {graph && (
        <>
          <div className="memory-settings-row memory-settings-switch-row">
            <span>{t('settings.memorySettings.enableGraph')}</span>
            <UiSwitch
              type="button"
              role="switch"
              aria-label={t('settings.memorySettings.enableGraph')}
              checked={graph.configuredEnabled}
              disabled={saving || loadFailed}
              onClick={() =>
                void update(async () => {
                  const result = await memoryClient.setGraphEnabled({
                    enabled: !graph.configuredEnabled,
                  });
                  setGraph(
                    (current) => current && { ...current, configuredEnabled: result.enabled },
                  );
                })
              }
            />
          </div>
          <div className="memory-settings-row">
            <UiSelect
              label={t('settings.memorySettings.extractionModel')}
              {...(detail ? { fieldDescription: detail } : {})}
              value={selected}
              options={choices}
              disabled={saving || loadFailed || !graph.configuredEnabled || deployment}
              onChange={(choice) => void update(() => onModelChange(choice))}
            />
          </div>
          {graph.configuredEnabled && !graph.effectiveEnabled && graph.reason && (
            <FeedbackToast blocking>
              {t('settings.memorySettings.graphExtractionIsUnavailableSee')}
            </FeedbackToast>
          )}
        </>
      )}
      {loadFailed ? (
        <MemorySettingsLoadError
          message={t('settings.memorySettings.couldNotLoadGraphStatus')}
          retry={() => {
            setLoadFailed(false);
            setRefresh((count) => count + 1);
          }}
        />
      ) : graph === null ? (
        <p className="memory-settings-hint" role="status">
          {t('settings.memorySettings.graphSettingsUnavailable')}
        </p>
      ) : graph === undefined ? (
        <LoadingLabel>{t('settings.memorySettings.loadingGraphStatus')}</LoadingLabel>
      ) : null}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </SettingsFieldGroup>
  );
}
