import { useRef, useState } from 'react';
import { Checkbox } from '@heroui/react/checkbox';
import { Input } from '@heroui/react/input';
import { Label } from '@heroui/react/label';
import type {
  ConfiguredModelProvider,
  ProviderCatalogDiscoveryResult,
  ModelMetadata,
  ModelProviderEndpoint,
  ModelProviderPreset,
  ProviderCatalogDiscoveryInput,
  ProviderEndpointTestResult,
  RuntimeModelProtocol,
  SaveConfiguredModelProvider,
} from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { UiSearchField } from '../../ui/ui-search-field.js';
import { UiSelect } from '../../ui/ui-select.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { allProtocols, capacity, protocolNames } from './model-compatibility-badges.js';
import {
  discoverFailure,
  modelErrorCode,
  modelFailure,
  providerInput,
  saveProvider,
} from './use-model-settings.js';

type Child = SaveConfiguredModelProvider['models'][number];
type Endpoint = ModelProviderEndpoint;
const limits = ['contextWindow', 'maxInputTokens', 'maxOutputTokens'] as const;

export function validLimits(metadata: ModelMetadata) {
  return (
    limits.every(
      (key) =>
        metadata[key] === undefined || (Number.isSafeInteger(metadata[key]) && metadata[key]! > 0),
    ) &&
    (!metadata.contextWindow ||
      !metadata.maxOutputTokens ||
      metadata.maxOutputTokens < metadata.contextWindow)
  );
}

function MetadataFields({
  value = {},
  onChange,
}: {
  value?: ModelMetadata | undefined;
  onChange(value: ModelMetadata): void;
}) {
  return (
    <div className="provider-limits">
      {limits.map((key) => (
        <label key={key} className="settings-form-field">
          {t(`providers.${key}`)}
          <Input
            variant="secondary"
            type="number"
            min={1}
            step={1}
            placeholder={t('providers.auto')}
            value={value[key] ?? ''}
            onChange={(event) => {
              const next = { ...value };
              if (event.target.value) next[key] = event.target.valueAsNumber;
              else delete next[key];
              onChange(next);
            }}
          />
        </label>
      ))}
    </div>
  );
}

function group(preset: ModelProviderPreset) {
  if (preset.id.includes(':')) return 'organization';
  if (!preset.endpoints.length) return 'custom';
  const hosts = preset.endpoints.map((e) =>
    URL.canParse(e.baseUrl) ? new URL(e.baseUrl).hostname : '',
  );
  if (hosts.some((host) => ['localhost', '127.0.0.1', '[::1]'].includes(host))) return 'local';
  if (
    /china|beijing|coding|\bplan\b/i.test(preset.name) ||
    hosts.some((host) => host.endsWith('.cn'))
  )
    return 'china';
  return 'global';
}

function PresetPicker({
  presets,
  value,
  onChange,
}: {
  presets: readonly ModelProviderPreset[];
  value: string | undefined;
  onChange(preset: ModelProviderPreset): void;
}) {
  const [search, setSearch] = useState('');
  const query = search.toLowerCase().trim();
  return (
    <details open={!value} className="provider-presets">
      <summary>
        {t('providers.preset')} ·{' '}
        {presets.find((p) => p.id === value)?.name ??
          t(value ? 'providers.missing' : 'providers.select')}
      </summary>
      <UiSearchField
        ariaLabel={t('providers.search')}
        placeholder={t('providers.search')}
        value={search}
        onChange={setSearch}
      />
      <div className="provider-options">
        {(['global', 'china', 'local', 'organization', 'custom'] as const).map((category) => {
          const entries = presets.filter(
            (p) =>
              group(p) === category &&
              [p.name, p.id, p.vendor, t(`providers.${category}`)]
                .join(' ')
                .toLowerCase()
                .includes(query),
          );
          return (
            !!entries.length && (
              <div key={category}>
                <strong>{t(`providers.${category}`)}</strong>
                {entries.map((p) => (
                  <button
                    className="pill"
                    type="button"
                    key={p.id}
                    aria-pressed={value === p.id}
                    onClick={(event) => {
                      onChange(p);
                      event.currentTarget.closest('details')!.open = false;
                      setSearch('');
                    }}
                  >
                    {category === 'custom' ? t('providers.custom') : p.name}
                  </button>
                ))}
              </div>
            )
          );
        })}
      </div>
    </details>
  );
}

export function requiresNewKey(
  saved: ConfiguredModelProvider | undefined,
  endpoints: readonly Endpoint[],
) {
  return (
    !!saved?.hasApiKey &&
    endpoints.some(
      (e) =>
        URL.canParse(e.baseUrl) &&
        !saved.endpoints.some(
          (old) =>
            URL.canParse(old.baseUrl) && new URL(old.baseUrl).origin === new URL(e.baseUrl).origin,
        ),
    )
  );
}

export function discoveryInput(
  saved: ConfiguredModelProvider | undefined,
  endpoint: Endpoint,
  key: string,
): ProviderCatalogDiscoveryInput {
  if (
    !key &&
    saved?.endpoints.some(
      (e) =>
        e.protocol === endpoint.protocol &&
        e.baseUrl === endpoint.baseUrl &&
        e.authHeader === endpoint.authHeader,
    )
  )
    return { providerConfigId: saved.id, protocol: endpoint.protocol };
  return { ...endpoint, ...(key && { apiKey: key }) };
}

function validEndpoint(endpoint: Endpoint) {
  return /^https?:\/\//i.test(endpoint.baseUrl) && URL.canParse(endpoint.baseUrl);
}

const blankEndpoint = (protocol: RuntimeModelProtocol): Endpoint => ({ protocol, baseUrl: '' });

function endpointKey({ protocol, baseUrl, authHeader }: Endpoint) {
  return JSON.stringify([protocol, baseUrl, authHeader]);
}

export function retainDiscoveryTokens(
  tokens: ReadonlyMap<string, string>,
  endpoints: readonly Endpoint[],
) {
  const keys = new Set(endpoints.map(endpointKey));
  return new Map([...tokens].filter(([key]) => keys.has(key)));
}

export function recordDiscovery(
  tokens: ReadonlyMap<string, string>,
  endpoint: Endpoint,
  token?: string,
) {
  const next = new Map(tokens);
  if (token) next.set(endpointKey(endpoint), token);
  else next.delete(endpointKey(endpoint));
  return next;
}

export function discoveryFields(tokens: ReadonlyMap<string, string>) {
  const discoveryTokens = [...new Set(tokens.values())];
  return discoveryTokens.length ? { discoveryTokens } : {};
}

export function providerTestFailure(
  result: ProviderEndpointTestResult,
  protocol: RuntimeModelProtocol,
) {
  if (result.httpStatus) {
    const detail = [401, 403].includes(result.httpStatus)
      ? t('settings.remote.keyRejected')
      : result.httpStatus === 429
        ? t('providers.testRateLimited')
        : t('settings.remote.checkEndpoint');
    return `HTTP ${result.httpStatus} · ${detail}`;
  }
  if (result.reason === 'network') return t('settings.remote.network');
  if (result.reason === 'protocol')
    return t('providers.testProtocol', { protocol: protocolNames[protocol] });
  return t('providers.testFailed');
}

export function ProviderForm({
  saved,
  presets,
  initialCatalog,
  protocols = allProtocols,
  onSaved,
  onClose,
  onChanged,
}: {
  saved: ConfiguredModelProvider | undefined;
  presets: readonly ModelProviderPreset[];
  initialCatalog?: ProviderCatalogDiscoveryResult | undefined;
  protocols?: readonly RuntimeModelProtocol[];
  onSaved(provider: ConfiguredModelProvider): void | Promise<void>;
  onClose(): void;
  onChanged?(): Promise<void>;
}) {
  const keyField = useRef<HTMLInputElement>(null);
  const [advanced, setAdvanced] = useState(
    !saved?.presetId ||
      !!saved.presetUnavailable ||
      !presets.find((p) => p.id === saved.presetId)?.endpoints.length ||
      !saved.endpoints.every(validEndpoint),
  );
  const [presetId, setPreset] = useState(saved?.presetId);
  const [name, setName] = useState(saved?.name ?? '');
  const [endpoints, setEndpoints] = useState<readonly Endpoint[]>(
    saved?.endpoints ?? [blankEndpoint(protocols[0]!)],
  );
  const [protocol, setProtocol] = useState(saved?.preferredProtocol ?? endpoints[0]!.protocol);
  const [key, setKey] = useState('');
  const [revision, setRevision] = useState(saved?.revision);
  const [defaults, setDefaults] = useState<ModelMetadata>(saved?.defaults ?? {});
  const [models, setModels] = useState<readonly Child[]>(saved ? providerInput(saved).models : []);
  const [manual, setManual] = useState('');
  const [catalog, setCatalog] = useState(initialCatalog?.models);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [verified, setVerified] = useState('');
  const endpoint = endpoints.find((e) => e.protocol === protocol)!;
  const [tokens, setTokens] = useState(() =>
    recordDiscovery(new Map(), endpoint, initialCatalog?.discoveryToken),
  );
  function changeKey(value: string) {
    setKey(value);
    setTokens(new Map());
    resetResults();
  }
  const reenter = requiresNewKey(saved, endpoints);
  const input = discoveryInput(saved, endpoint, key.trim());
  const canProbe =
    validEndpoint(endpoint) && (!saved?.hasApiKey || !!key.trim() || 'providerConfigId' in input);
  const capacityValid =
    validLimits(defaults) &&
    models.every((m) => validLimits({ ...defaults, ...m.metadataOverrides }));
  const valid =
    name.trim() &&
    models.length &&
    capacityValid &&
    (!reenter || key.trim()) &&
    endpoints.every(validEndpoint);
  function resetResults() {
    setCatalog(undefined);
    setVerified('');
    setError('');
  }
  function changeEndpoints(next: readonly Endpoint[], preferred: RuntimeModelProtocol) {
    if (
      key &&
      next.some(
        (e) =>
          !URL.canParse(e.baseUrl) ||
          !endpoints.some(
            (old) =>
              URL.canParse(old.baseUrl) &&
              new URL(old.baseUrl).origin === new URL(e.baseUrl).origin,
          ),
      )
    )
      changeKey('');
    else setTokens((current) => retainDiscoveryTokens(current, next));
    if (!next.every(validEndpoint)) setAdvanced(true);
    setEndpoints(next);
    setProtocol(preferred);
    resetResults();
  }
  function toggle(model: string, label: string, checked: boolean) {
    const original = saved && providerInput(saved).models.find((m) => m.model === model);
    setModels((current) =>
      checked
        ? [...current, original ?? { model, name: label || model }]
        : current.filter((m) => m.model !== model),
    );
  }
  async function perform(action: () => Promise<void>, formatError = modelFailure) {
    setBusy(true);
    setError('');
    setVerified('');
    try {
      await action();
    } catch (failure) {
      if (!endpoints.every(validEndpoint) || modelErrorCode(failure) === 'invalid_request')
        setAdvanced(true);
      setError(formatError(failure));
    } finally {
      setBusy(false);
    }
  }
  async function discover() {
    setCatalog(undefined);
    const result = await client.discoverProviderCatalog(input);
    if (result.revision !== undefined) {
      if (revision !== undefined && result.revision !== revision + 1) {
        await onChanged?.();
        throw new Error('conflict');
      }
      setRevision(result.revision);
      await onChanged?.();
    }
    setTokens((current) => recordDiscovery(current, endpoint, result.discoveryToken));
    setCatalog(result.models);
  }
  async function submit() {
    const selected = new Set(endpoints.map((e) => e.protocol));
    const provider = await saveProvider({
      ...discoveryFields(tokens),
      ...(saved && { id: saved.id }),
      expectedRevision: revision ?? null,
      name: name.trim(),
      endpoints,
      preferredProtocol: protocol,
      ...(presetId && { presetId }),
      ...(key.trim() && { apiKey: key.trim() }),
      ...(Object.keys(defaults).length && { defaults }),
      models: models.map(({ allowedProtocols, preferredProtocol, metadataOverrides, ...child }) => {
        const allowed = allowedProtocols?.filter((p) => selected.has(p));
        if (allowed && !allowed.length) throw new Error('invalid_request');
        return {
          ...child,
          ...(allowed && { allowedProtocols: allowed }),
          ...(preferredProtocol && selected.has(preferredProtocol) && { preferredProtocol }),
          ...(metadataOverrides && Object.keys(metadataOverrides).length && { metadataOverrides }),
        };
      }),
    });
    onClose();
    await onSaved(provider);
  }
  const selectedModels = new Map(models.map((m) => [m.model, m]));
  const options = new Map(catalog?.map((entry) => [entry.id, entry]));
  for (const model of models) {
    if (!options.has(model.model)) options.set(model.model, { id: model.model, name: model.name });
  }
  const customFirst =
    !presetId ||
    !!saved?.presetUnavailable ||
    !presets.find((p) => p.id === presetId)?.endpoints.length;
  const advancedSection = (
    <details
      className="provider-advanced"
      open={advanced}
      onToggle={(event) => setAdvanced(event.currentTarget.open)}
    >
      <summary>
        {t(endpoints.length === 1 ? 'providers.advancedOne' : 'providers.advanced', {
          count: endpoints.length,
        })}
      </summary>
      <div className="provider-section">
        <label className="settings-form-field">
          {t('settings.modelSettings.displayName')}
          <Input
            variant="secondary"
            value={name}
            required
            maxLength={256}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <section className="provider-section">
          <h3>{t('providers.endpoints')}</h3>
          <div className="provider-actions">
            {protocols.map((p) => {
              const active = endpoints.some((e) => e.protocol === p);
              return (
                <button
                  type="button"
                  className="pill"
                  key={p}
                  aria-pressed={active}
                  disabled={active && endpoints.length === 1}
                  onClick={() => {
                    const next = active
                      ? endpoints.filter((e) => e.protocol !== p)
                      : [...endpoints, blankEndpoint(p)];
                    changeEndpoints(next, active && protocol === p ? next[0]!.protocol : protocol);
                  }}
                >
                  {protocolNames[p]}
                </button>
              );
            })}
          </div>
          {endpoints.map((item) => {
            const update = (value: Endpoint) =>
              changeEndpoints(
                endpoints.map((e) => (e === item ? value : e)),
                protocol,
              );
            return (
              <div className="provider-endpoint" key={item.protocol}>
                <label className="settings-form-field">
                  {protocolNames[item.protocol]}
                  <Input
                    variant="secondary"
                    required
                    type="url"
                    placeholder="https://api.example.com/v1"
                    maxLength={2048}
                    value={item.baseUrl}
                    onChange={(e) => update({ ...item, baseUrl: e.target.value.trim() })}
                  />
                </label>
                <UiSelect
                  label={t('providers.auth')}
                  disabled={busy}
                  value={item.authHeader ?? 'auto'}
                  options={['auto', 'authorization', 'x-api-key', 'x-goog-api-key'].map(
                    (value) => ({
                      value,
                      label: value === 'auto' ? t('providers.auto') : value,
                    }),
                  )}
                  onChange={(value) =>
                    update({
                      protocol: item.protocol,
                      baseUrl: item.baseUrl,
                      ...(value !== 'auto' && {
                        authHeader: value as NonNullable<Endpoint['authHeader']>,
                      }),
                    })
                  }
                />
              </div>
            );
          })}
        </section>
        <UiSelect
          label={t('providers.preferred')}
          value={protocol}
          disabled={busy}
          options={endpoints.map((e) => ({
            value: e.protocol,
            label: protocolNames[e.protocol],
          }))}
          onChange={(value) => {
            setProtocol(value as RuntimeModelProtocol);
            resetResults();
          }}
        />
        <details>
          <summary>{t('providers.defaults')}</summary>
          <p className="settings-form-description">{t('providers.autoHelp')}</p>
          <MetadataFields value={defaults} onChange={setDefaults} />
        </details>
      </div>
    </details>
  );
  return (
    <SettingsFormDialog
      className="provider-dialog"
      title={t(saved ? 'providers.edit' : 'providers.add')}
      busy={busy}
      onClose={onClose}
      submitDisabled={!valid}
      submitLabel={t('providers.save')}
      onSubmit={() => perform(submit)}
    >
      <fieldset className="provider-fields" disabled={busy}>
        <PresetPicker
          presets={presets}
          value={presetId}
          onChange={(preset) => {
            if (!saved && preset.id !== presetId) {
              setModels([]);
              setDefaults({});
              setManual('');
            }
            setPreset(preset.id);
            setAdvanced(!preset.endpoints.length);
            if (preset.endpoints.length && preset.endpoints.every(validEndpoint))
              keyField.current?.focus();
            setName(preset.endpoints.length ? preset.name : '');
            changeKey('');
            const next = preset.endpoints.length
              ? preset.endpoints
              : [blankEndpoint(protocols[0]!)];
            changeEndpoints(next, preset.preferredProtocol ?? next[0]!.protocol);
          }}
        />
        {customFirst && advancedSection}
        <label className="settings-form-field">
          {t('settings.decisionSettings.apiKey')}{' '}
          {saved?.hasApiKey && !reenter && <small>{t('providers.savedKey')}</small>}
          <Input
            variant="secondary"
            ref={keyField}
            type="password"
            autoComplete="new-password"
            value={key}
            required={reenter}
            maxLength={16384}
            placeholder={saved?.hasApiKey && !reenter ? '••••' : t('providers.keyHint')}
            onChange={(e) => changeKey(e.target.value)}
          />
        </label>
        {reenter && (
          <p role="alert" className="provider-warning">
            {t('providers.reenter')}
          </p>
        )}
        <section className="provider-section">
          <div className="provider-line">
            <h3>{t('providers.models')}</h3>
            <button
              className="pill"
              type="button"
              disabled={!canProbe}
              onClick={() => perform(discover, discoverFailure)}
            >
              {t('providers.discover')}
            </button>
          </div>
          {catalog && !catalog.length && <p>{t('settings.modelSettings.noAvailableModels')}</p>}
          {!!options.size && (
            <div className="gpt-model-options">
              {[...options.values()].map((entry) => {
                const m = selectedModels.get(entry.id);
                const label = m?.name || entry.name;
                return (
                  <div className="provider-option" key={entry.id}>
                    <div className="provider-line">
                      <Checkbox
                        isDisabled={busy}
                        isSelected={!!m}
                        onChange={(checked) => toggle(entry.id, entry.name, checked)}
                      >
                        <Checkbox.Content className="gpt-model-option">
                          <Checkbox.Control>
                            <Checkbox.Indicator />
                          </Checkbox.Control>
                          <Label>
                            {label && label !== entry.id ? label + ' · ' : ''}
                            {entry.id}
                            {!!entry.metadata?.contextWindow && (
                              <small>{capacity(entry.metadata.contextWindow)}</small>
                            )}
                          </Label>
                        </Checkbox.Content>
                      </Checkbox>
                      {m && (
                        <button
                          type="button"
                          className="pill"
                          disabled={!canProbe}
                          onClick={() =>
                            perform(async () => {
                              const result = await client.testProviderEndpoint({
                                ...input,
                                model: m.model,
                              });
                              if (result.ok) setVerified(m.model);
                              else setError(providerTestFailure(result, protocol));
                            })
                          }
                        >
                          {t('settings.remote.test')}
                        </button>
                      )}
                    </div>
                    {m && (
                      <>
                        {verified === m.model && (
                          <p role="status">{t('settings.remote.verified')}</p>
                        )}
                        <details>
                          <summary>{t('providers.overrides')}</summary>
                          <MetadataFields
                            value={m.metadataOverrides}
                            onChange={(metadataOverrides) =>
                              setModels(
                                models.map((other) =>
                                  m === other ? { ...m, metadataOverrides } : other,
                                ),
                              )
                            }
                          />
                        </details>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          <div className="provider-line">
            <Input
              variant="secondary"
              aria-label={t('settings.modelSettings.modelId')}
              placeholder={t('settings.modelSettings.modelId')}
              value={manual}
              maxLength={256}
              onChange={(e) => setManual(e.target.value)}
            />
            <button
              type="button"
              className="pill"
              disabled={!manual.trim() || models.some((m) => m.model === manual.trim())}
              onClick={() => {
                toggle(manual.trim(), manual.trim(), true);
                setManual('');
              }}
            >
              + {t('providers.addManually')}
            </button>
          </div>
        </section>
        {!customFirst && advancedSection}
        {!capacityValid && (
          <p className="provider-warning" role="alert">
            {t('providers.invalidLimits')}
          </p>
        )}
        {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      </fieldset>
    </SettingsFormDialog>
  );
}
