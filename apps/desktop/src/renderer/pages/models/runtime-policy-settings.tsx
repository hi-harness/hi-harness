import { useEffect, useState } from 'react';
import type { ChatProfile, RuntimeModelPolicy } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { SettingsFieldGroup } from '../settings/settings-field-group.js';
import { protocolNames } from './model-compatibility-badges.js';
import { modelErrorCode, modelFailure, useModelScope } from './use-model-settings.js';
import './provider-settings.css';

function PolicyRow({
  profile,
  showId,
  policy,
  onSaved,
  retry,
}: {
  profile: ChatProfile;
  showId: boolean;
  policy: RuntimeModelPolicy;
  onSaved(policy: RuntimeModelPolicy): void;
  retry(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [empty, setEmpty] = useState(false);
  const native = policy.mode === 'native-only';
  useEffect(() => {
    let active = true;
    setEmpty(false);
    setError('');
    if (native && profile.availability === 'ready')
      void client.models(profile.profileId).then(
        (models) => {
          if (active) setEmpty(!models.some((m) => m.source === 'native' && m.available !== false));
        },
        () => {
          if (active) setError(t('desktop.chat.modelListUnavailable'));
        },
      );
    return () => {
      active = false;
    };
  }, [native, profile.profileId, profile.availability]);
  return (
    <div className="provider-line">
      <div>
        <strong>{t('providers.nativeOnly')}</strong>
        {showId && <p>{profile.profileId}</p>}
        <p>
          {t(
            policy.lockedByHost
              ? 'providers.locked'
              : native
                ? 'providers.nativeHelp'
                : 'providers.coexistHelp',
          )}
        </p>
        {native && empty && <p role="status">{t('providers.noNative')}</p>}
        {error && <PolicyError error={error} retry={retry} />}
      </div>
      <UiSwitch
        aria-label={profile.profileId + ' · ' + t('providers.nativeOnly')}
        checked={native}
        disabled={busy || policy.lockedByHost}
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            const saved = await client.saveRuntimeModelPolicy({
              profileId: profile.profileId,
              mode: native ? 'coexist' : 'native-only',
              expectedRevision: policy.revision || null,
            });
            onSaved(saved);
          } catch (failure) {
            setError(modelFailure(failure));
          } finally {
            setBusy(false);
          }
        }}
      />
    </div>
  );
}

function PolicyError({ error, retry }: { error: string; retry(): void }) {
  return (
    <>
      <FeedbackToast tone="danger">{error}</FeedbackToast>
      <button type="button" className="pill" onClick={retry}>
        {t('desktop.modelPicker.retry')}
      </button>
    </>
  );
}

export async function readRuntimePolicies() {
  try {
    return await client.runtimeModelPolicies();
  } catch (error) {
    const code = modelErrorCode(error);
    if (code === 'not_found' || code === 'gateway_http_404') return [];
    throw error;
  }
}

export function RuntimeModelSources({
  profiles,
  onConfigureModel,
  onChanged,
}: {
  profiles: readonly ChatProfile[];
  onConfigureModel(): void;
  onChanged(): void;
}) {
  const scope = useModelScope();
  const [policies, setPolicies] = useState<RuntimeModelPolicy[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const ids = JSON.stringify(profiles.map((profile) => profile.profileId));
  useEffect(() => {
    let active = true;
    setPolicies(undefined);
    setError('');
    void readRuntimePolicies().then(
      (result) => {
        if (active) setPolicies(result);
      },
      (failure) => {
        if (active) setError(modelFailure(failure));
      },
    );
    return () => {
      active = false;
    };
  }, [scope, ids, revision]);
  return (
    <RuntimePolicySettings
      profiles={profiles}
      policies={policies}
      error={error}
      retry={() => setRevision((n) => n + 1)}
      onConfigureModel={onConfigureModel}
      onSaved={(saved) => {
        setPolicies((current) =>
          current?.map((p) => (p.profileId === saved.profileId ? saved : p)),
        );
        onChanged();
      }}
    />
  );
}

export function RuntimePolicySettings({
  profiles,
  policies,
  error,
  retry,
  onConfigureModel,
  onSaved,
}: {
  profiles: readonly ChatProfile[];
  policies: readonly RuntimeModelPolicy[] | undefined;
  error: string;
  retry(): void;
  onConfigureModel(): void;
  onSaved(policy: RuntimeModelPolicy): void;
}) {
  const protocols = [...new Set(profiles.flatMap((p) => p.modelProtocols ?? []))];
  if (!protocols.length) return null;
  const rows = profiles.map((profile) => {
    const policy = policies?.find((item) => item.profileId === profile.profileId);
    return policy && profile.modelProtocols?.length ? (
      <PolicyRow
        key={profile.profileId}
        profile={profile}
        showId={profiles.some((p) => p.kind === profile.kind && p.profileId !== profile.profileId)}
        policy={policy}
        onSaved={onSaved}
        retry={retry}
      />
    ) : null;
  });
  return (
    <SettingsFieldGroup
      title={t('providers.sources')}
      description={t('providers.protocols', {
        protocols: protocols.map((p) => protocolNames[p]).join(' · '),
      })}
      cardClassName="settings-form-group provider-settings-card runtime-model-sources"
      headingInside
      actions={
        <button type="button" className="pill" onClick={onConfigureModel}>
          {t('providers.manage')}
        </button>
      }
    >
      {error ? (
        <PolicyError error={error} retry={retry} />
      ) : !policies ? (
        <LoadingLabel>{t('settings.harnessSettings.loading')}</LoadingLabel>
      ) : (
        rows.some(Boolean) && (
          <>
            <p>{t('providers.coexist')}</p>
            {rows}
          </>
        )
      )}
    </SettingsFieldGroup>
  );
}
