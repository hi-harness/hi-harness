import { useCallback, useEffect, useRef, useState } from 'react';
import { driverProtocolForEndpoint } from '@hi-harness/contracts';
import type {
  ConfiguredModelProvider,
  ConfiguredProviderModel,
  GatewayStatus,
  SaveConfiguredModelProvider,
} from '@hi-harness/contracts';
import { client, gatewayRequest } from '../../host/chat-client.js';
import { desktopIdentity } from '../../host/account-client.js';
import {
  filterInstalledProfiles,
  loadHarnessInstallations,
  UNCONNECTED_OPENCODE_PROFILE_ID,
} from './use-runtime-catalogs.js';
import { t } from '../../i18n/locale.js';

export function modelErrorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error
    ? error.code
    : error instanceof Error
      ? error.message
      : undefined;
}

export function modelFailure(error: unknown) {
  switch (modelErrorCode(error)) {
    case 'conflict':
      return t('settings.modelSettings.theConfigurationChangedOrThe');
    case 'unauthenticated':
      return t('settings.modelSettings.signInAgainToConfigure');
    case 'forbidden':
      return t('settings.modelSettings.thisAccountLacksAccessTo');
    case 'provider_auth_failed':
    case 'gateway_http_502':
      return t('settings.remote.keyRejected');
    case 'rate_limited':
    case 'gateway_http_429':
      return t('providers.testRateLimited');
    case 'invalid_request':
      return t('settings.modelSettings.checkTheModelNameProtocol');
    case 'too_large':
      return t('providers.tooLarge');
    default:
      return t('settings.modelSettings.theActionIsUnconfirmedReopen');
  }
}

export function discoverFailure(error: unknown) {
  switch (modelErrorCode(error)) {
    case 'unavailable':
    case 'gateway_http_503':
      return t('providers.discoverUnavailable');
    default:
      return modelFailure(error);
  }
}

type ModelReads = Pick<typeof client, 'configuredModelProviders' | 'modelConfigurations'>;
const readStatus = async () => (await gatewayRequest('/v1/status', 'GET')) as GatewayStatus;

// A hidden route can look like an old Gateway. Only the paired read proves legacy support.
export async function readProviders(api: ModelReads = client, status = readStatus) {
  const advertised = (await status()).capabilities?.configuredModelProviders;
  try {
    return { providers: await api.configuredModelProviders(), legacy: false as const };
  } catch (error) {
    if (advertised !== undefined || modelErrorCode(error) !== 'not_found') throw error;
    return { providers: [], legacy: true as const, items: await api.modelConfigurations() };
  }
}

export async function readInferenceCatalog() {
  const result = await readProviders();
  const items = result.legacy ? result.items : await client.modelConfigurations();
  return { items, providers: result.providers, legacy: result.legacy };
}

export function modelEndpoints(provider: ConfiguredModelProvider, model: ConfiguredProviderModel) {
  return provider.endpoints.filter(
    ({ protocol }) => !model.allowedProtocols || model.allowedProtocols.includes(protocol),
  );
}

export const driverProtocol = driverProtocolForEndpoint;

// Drop display metadata and discovery responses before crossing the installed Windows pipe.
export function providerInput(provider: ConfiguredModelProvider): SaveConfiguredModelProvider {
  const { revision, hasApiKey: _key, presetUnavailable: _missing, models, ...fields } = provider;
  return {
    ...fields,
    expectedRevision: revision,
    models: models.map(({ resolvedMetadata: _metadata, ...model }) => model),
  };
}

export function saveProvider(input: SaveConfiguredModelProvider) {
  if (new TextEncoder().encode(JSON.stringify(input)).length > 112 * 1024)
    throw new Error('too_large');
  return client.saveConfiguredModelProvider(input);
}

export async function loadSettings() {
  const result = await readInferenceCatalog();
  if (result.legacy) return { ...result, presets: [], profiles: [] };
  const [presets, rawProfiles, installations] = await Promise.all([
    client.modelProviderPresets(),
    client.profiles(undefined, 'selection'),
    loadHarnessInstallations(client, desktopIdentity()),
  ]);
  const profiles = filterInstalledProfiles(rawProfiles, installations).filter(
    (profile) =>
      profile.availability === 'ready' &&
      profile.profileId !== UNCONNECTED_OPENCODE_PROFILE_ID &&
      !!profile.modelProtocols?.length,
  );
  return { ...result, presets, profiles };
}

export function useModelScope(profileId?: string) {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const invalidate = () => setRevision((n) => n + 1);
    window.addEventListener('hh-identity-changed', invalidate);
    window.addEventListener('hh-gateways-changed', invalidate);
    return () => {
      window.removeEventListener('hh-identity-changed', invalidate);
      window.removeEventListener('hh-gateways-changed', invalidate);
    };
  }, []);
  return JSON.stringify([desktopIdentity(), profileId, revision]);
}

export function useModelSettings(onChanged: () => void) {
  const [data, setData] = useState<Awaited<ReturnType<typeof loadSettings>>>();
  const [error, setError] = useState('');
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++request.current;
    setError('');
    try {
      const next = await loadSettings();
      if (id === request.current) setData(next);
    } catch (failure) {
      if (id === request.current) {
        setData(undefined);
        setError(modelFailure(failure));
      }
    }
  }, []);
  useEffect(() => {
    void refresh();
    return () => {
      request.current++;
    };
  }, [refresh]);
  async function changed() {
    onChanged();
    await refresh();
  }
  return { data, error, refresh, changed };
}
