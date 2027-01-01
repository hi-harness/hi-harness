import { Button } from '@heroui/react/button';
import type { ModelProviderPreset, RuntimeModelProtocol } from '@hi-harness/contracts';
import { useEffect, useState } from 'react';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { ModelForm, legacyProtocols } from './model-settings.js';
import { ProviderForm } from './provider-form.js';
import {
  driverProtocol,
  modelFailure,
  readProviders,
  useModelScope,
} from './use-model-settings.js';
import './provider-settings.css';

export function compatiblePresets(
  presets: readonly ModelProviderPreset[],
  protocols: readonly RuntimeModelProtocol[],
  kind: string,
): ModelProviderPreset[] {
  return presets.flatMap((preset) => {
    if (!preset.endpoints.length) return [preset];
    const endpoints = preset.endpoints.filter((endpoint) => {
      const protocol = driverProtocol(endpoint, kind);
      return protocol && protocols.includes(protocol);
    });
    if (!endpoints.length) return [];
    const preferredProtocol =
      endpoints.find((e) => e.protocol === preset.preferredProtocol)?.protocol ??
      endpoints[0]!.protocol;
    return [{ ...preset, endpoints, preferredProtocol }];
  });
}

interface SetupProps {
  kind: string;
  profileId?: string | undefined;
  protocols: readonly RuntimeModelProtocol[];
  direct?: boolean;
  legacy?: boolean | undefined;
  onSaved(id?: string): void;
}

export function SetupModelButton(props: SetupProps) {
  const scope = useModelScope(props.profileId);
  return <ScopedSetupButton key={scope} {...props} />;
}

function ScopedSetupButton({ kind, protocols, direct = false, legacy, onSaved }: SetupProps) {
  const [opening, setOpening] = useState(false);
  const [presets, setPresets] = useState<ModelProviderPreset[] | null>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!opening) return;
    let active = true;
    async function open() {
      const useLegacy = legacy ?? (await readProviders()).legacy;
      if (!active) return;
      const options = useLegacy ? null : await client.modelProviderPresets();
      if (active) setPresets(options);
    }
    void open()
      .catch((failure) => {
        if (active) setError(modelFailure(failure));
      })
      .finally(() => {
        if (active) setOpening(false);
      });
    return () => {
      active = false;
    };
  }, [opening, legacy]);
  const close = () => setPresets(undefined);
  const supported = legacyProtocols.filter((p) => protocols.includes(p));
  return (
    <>
      <Button
        type="button"
        variant={direct ? 'secondary' : 'ghost'}
        {...(direct ? { size: 'sm' as const } : { className: 'account-link' })}
        aria-haspopup="dialog"
        isDisabled={opening}
        onPress={() => {
          setError('');
          setOpening(true);
        }}
      >
        {t(
          opening
            ? 'settings.harnessSettings.loading'
            : direct
              ? 'settings.remote.key'
              : 'settings.modelSettings.customModels',
        )}
      </Button>
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {presets === null ? (
        supported.length ? (
          <ModelForm
            direct={direct}
            value={null}
            protocols={supported}
            onCancel={close}
            onSaved={async (id) => {
              close();
              onSaved(id);
            }}
          />
        ) : (
          <FeedbackToast tone="danger">
            {t('settings.modelSettings.noAvailableModels')}
          </FeedbackToast>
        )
      ) : (
        presets && (
          <ProviderForm
            saved={undefined}
            presets={compatiblePresets(presets, protocols, kind)}
            protocols={protocols}
            onClose={close}
            onSaved={(saved) =>
              onSaved(saved.models.find((m) => m.enabled)?.id ?? saved.models[0]?.id)
            }
          />
        )
      )}
    </>
  );
}
