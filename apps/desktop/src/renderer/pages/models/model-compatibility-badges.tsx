import type {
  ChatProfile,
  ConfiguredModelProvider,
  ConfiguredProviderModel,
  ModelProviderEndpoint,
  RuntimeKind,
  RuntimeModelProtocol,
} from '@hi-harness/contracts';
import { Fragment } from 'react';
import { t } from '../../i18n/locale.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { runtimeLabel } from './model-picker-rail.js';
import { driverProtocol, modelEndpoints } from './use-model-settings.js';

export const protocolNames = {
  responses: 'OpenAI Responses',
  'chat-completions': 'OpenAI Chat Completions',
  'anthropic-messages': 'Anthropic Messages',
  gemini: 'Gemini',
} satisfies Record<RuntimeModelProtocol, string>;
export const allProtocols = Object.keys(protocolNames) as RuntimeModelProtocol[];

export function capacity(value?: number) {
  if (!value) return t('providers.unknown');
  if (value % (1024 * 1024) === 0) return value / (1024 * 1024) + 'M';
  if (value % 1_000_000 === 0) return value / 1_000_000 + 'M';
  if (value % 1000 === 0) return value / 1000 + 'K';
  if (value % 1024 === 0) return value / 1024 + 'K';
  return value.toLocaleString();
}

type Policy = 'available' | 'restricted' | 'locked';
interface Match {
  profile: ChatProfile;
  protocols: RuntimeModelProtocol[];
  status: Policy;
}
type Compatibility = Record<Policy, Match[]> & { targetRuntimeKind?: RuntimeKind };

function matchProfiles(
  endpoints: readonly ModelProviderEndpoint[],
  profiles: readonly ChatProfile[],
): Compatibility {
  const result: Compatibility = { available: [], restricted: [], locked: [] };
  const kinds = new Set<RuntimeKind>();
  const seen = new Set<string>();
  for (const profile of profiles) {
    if (
      profile.availability !== 'ready' ||
      !profile.modelProtocols?.length ||
      seen.has(profile.profileId)
    )
      continue;
    const protocols = profile.modelProtocols.filter((protocol) =>
      endpoints.some((endpoint) => driverProtocol(endpoint, profile.kind) === protocol),
    );
    if (!protocols.length) continue;
    seen.add(profile.profileId);
    const status =
      profile.externalProviderMode !== 'native-only'
        ? 'available'
        : profile.externalProviderModeLocked
          ? 'locked'
          : 'restricted';
    result[status].push({ profile, protocols, status });
    if (status !== 'available') kinds.add(profile.kind);
  }
  if (kinds.size === 1) result.targetRuntimeKind = [...kinds][0]!;
  return result;
}

export function modelCompatibility(
  provider: ConfiguredModelProvider,
  model: ConfiguredProviderModel,
  profiles: readonly ChatProfile[],
) {
  return matchProfiles(modelEndpoints(provider, model), profiles);
}

export function summarizeProviderCompatibility(
  provider: ConfiguredModelProvider,
  profiles: readonly ChatProfile[],
) {
  const enabled = provider.models.filter((model) => model.enabled);
  const endpoints = new Set(enabled.flatMap((model) => modelEndpoints(provider, model)));
  return {
    enabledCount: enabled.length,
    totalCount: provider.models.length,
    ...matchProfiles([...endpoints], profiles),
  };
}

export function compatibilityLabel({
  enabledCount,
  available,
  restricted,
  locked,
}: ReturnType<typeof summarizeProviderCompatibility>) {
  if (!enabledCount) return t('providers.noneEnabled');
  const count = restricted.length + locked.length;
  if (!available.length) {
    if (!count) return t('providers.noCompatible');
    if (!restricted.length) return t('providers.hostDisabled');
    return count === 1
      ? t('providers.oneNative', { runtime: runtimeLabel(restricted[0]!.profile.kind) })
      : t('providers.allNative', { count });
  }
  const names = [...new Set(available.map(({ profile }) => runtimeLabel(profile.kind)))];
  const label =
    names.length > 2
      ? t('providers.availableCount', { count: names.length })
      : t('providers.availableIn', { names: names.join(t('providers.separator')) });
  if (!count) return label;
  if (count === 1) {
    const only = restricted[0] ?? locked[0]!;
    if (!available.some(({ profile }) => profile.kind === only.profile.kind))
      return (
        label +
        ' · ' +
        t(restricted.length ? 'providers.oneNative' : 'providers.oneLocked', {
          runtime: runtimeLabel(only.profile.kind),
        })
      );
  }
  return label + ' · ' + t('providers.restrictedCount', { count });
}

export function RuntimeSettingsLink({
  summary,
  onOpenRuntime,
}: {
  summary: Compatibility & { enabledCount?: number };
  onOpenRuntime: ((kind?: RuntimeKind) => void) | undefined;
}) {
  if (
    !onOpenRuntime ||
    summary.enabledCount === 0 ||
    (summary.available.length && !summary.restricted.length && !summary.locked.length)
  )
    return null;
  const locked = summary.locked.length && !summary.restricted.length;
  return (
    <button
      type="button"
      className="provider-runtime-link"
      onClick={() => onOpenRuntime(summary.targetRuntimeKind)}
    >
      {t(locked ? 'providers.viewSettings' : 'desktop.modelPicker.runtimeSettings')} ↗
    </button>
  );
}

export function ModelDetailsDialog({
  provider,
  model,
  profiles,
  onClose,
  onOpenRuntime,
}: {
  provider: ConfiguredModelProvider;
  model?: ConfiguredProviderModel;
  profiles: readonly ChatProfile[];
  onClose(): void;
  onOpenRuntime?: ((kind?: RuntimeKind) => void) | undefined;
}) {
  const summary: Compatibility & { enabledCount?: number } = model
    ? modelCompatibility(provider, model, profiles)
    : summarizeProviderCompatibility(provider, profiles);
  const matches = [...summary.available, ...summary.restricted, ...summary.locked];
  const metadata = model?.resolvedMetadata;
  return (
    <SettingsFormDialog
      title={model?.name ?? provider.name}
      className="provider-dialog"
      onClose={onClose}
    >
      <section className="provider-section provider-details">
        <p>
          {model && provider.name + ' · '}
          {t(provider.hasApiKey ? 'providers.savedKey' : 'providers.noKey')}
        </p>
        {model && (
          <dl>
            <dt>{t('settings.modelSettings.modelId')}</dt>
            <dd>{model.model}</dd>
            {(['contextWindow', 'maxInputTokens', 'maxOutputTokens'] as const).map((field) => (
              <Fragment key={field}>
                <dt>{t(`providers.${field}`)}</dt>
                <dd>
                  {metadata?.[field]?.toLocaleString() ?? t('providers.unknown')}
                  {metadata?.[field] && (
                    <small> · {t(`providers.${metadata.sources[field]}`)}</small>
                  )}
                </dd>
              </Fragment>
            ))}
            {!!metadata?.reasoningEfforts?.length && (
              <>
                <dt>{t('providers.efforts')}</dt>
                <dd>{metadata.reasoningEfforts.join(' · ')}</dd>
              </>
            )}
          </dl>
        )}
        <h3>{t('providers.compatible')}</h3>
        {matches.length ? (
          <table>
            <thead>
              <tr>
                <th>{t('providers.runtime')}</th>
                <th>{t('settings.modelSettings.protocol')}</th>
                <th>{t('providers.policy')}</th>
              </tr>
            </thead>
            <tbody>
              {matches.map(({ profile, protocols, status }) => (
                <tr key={profile.profileId}>
                  <th scope="row">
                    {runtimeLabel(profile.kind)}
                    {profiles.some(
                      (p) => p.kind === profile.kind && p.profileId !== profile.profileId,
                    ) && <small> · {profile.profileId}</small>}
                  </th>
                  <td>{protocols.map((p) => protocolNames[p]).join(' · ')}</td>
                  <td>
                    {t(
                      status === 'available'
                        ? 'providers.available'
                        : status === 'restricted'
                          ? 'providers.native'
                          : 'providers.hostLocked',
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p>
            {t(summary.enabledCount === 0 ? 'providers.noneEnabled' : 'providers.noCompatible')}
          </p>
        )}
        <p>{t('providers.compatibilityNote')}</p>
        <RuntimeSettingsLink summary={summary} onOpenRuntime={onOpenRuntime} />
      </section>
    </SettingsFormDialog>
  );
}
