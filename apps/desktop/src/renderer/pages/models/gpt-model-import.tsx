import { FeedbackToast } from '../../ui/result-toast.js';
import { Checkbox } from '@heroui/react/checkbox';
import { Input } from '@heroui/react/input';
import { Label } from '@heroui/react/label';
import { useLayoutEffect, useState } from 'react';
import type { GptImportCredential, RuntimeModelConfiguration } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { SettingsFormView } from '../settings/settings-form-dialog.js';
import { LoadingLabel } from '../../ui/loading.js';

const openAiBaseUrl = 'https://api.openai.com/v1';

export function GptModelImport({
  items,
  active: visible,
  onAdd,
  onCancel,
  onImported,
}: {
  items: RuntimeModelConfiguration[];
  active: boolean;
  onAdd(): void;
  onCancel(): void;
  onImported(count: number): Promise<void>;
}) {
  const openAi = items.filter((item) => item.baseUrl?.replace(/\/+$/, '') === openAiBaseUrl);
  const savedId = openAi.find((item) => item.hasApiKey)?.id;
  const [key, setKey] = useState<string>();
  const usingSaved = key === undefined && !!savedId;
  const [models, setModels] = useState<string[]>();
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const hasKey = !!(usingSaved || key?.trim());
  useLayoutEffect(() => {
    setModels(undefined);
    setSelected([]);
    setError('');
  }, [usingSaved, savedId, key]);
  useLayoutEffect(() => {
    if (!visible || !hasKey || models) return;
    setError('');
    let active = true;
    const timer = window.setTimeout(
      async () => {
        try {
          const ids = await client.discoverGptModels(
            usingSaved ? { configurationId: savedId! } : { apiKey: key!.trim() },
          );
          if (active) setModels(ids);
        } catch (e) {
          if (active)
            setError(
              t(
                e instanceof Error &&
                  ['forbidden', 'invalid_request', 'not_found'].includes(e.message)
                  ? 'settings.modelSettings.gptKeyRejected'
                  : 'settings.modelSettings.gptDiscoveryFailed',
              ),
            );
        }
      },
      usingSaved ? 0 : 650,
    );
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [visible, models, usingSaved, savedId, key, attempt, hasKey]);
  async function submit() {
    if (!selected.length || saving) return;
    setSaving(true);
    setError('');
    const credential: GptImportCredential = usingSaved
      ? { configurationId: savedId! }
      : { apiKey: key!.trim() };
    try {
      const result = await client.importGptModels(credential, selected);
      await onImported(result.added);
    } catch {
      setError(t('settings.modelSettings.gptImportFailed'));
    } finally {
      setSaving(false);
    }
  }
  if (!visible) return null;
  return (
    <SettingsFormView
      headerActions={
        <button type="button" className="pill" disabled={saving} onClick={onAdd}>
          {t('settings.modelSettings.addModel')}
        </button>
      }
      title={t('settings.modelSettings.importGpt')}
      description={t('settings.modelSettings.importInstructions')}
      onClose={onCancel}
      onSubmit={submit}
      submitLabel={
        saving
          ? t('settings.modelSettings.saving')
          : t('settings.modelSettings.gptImportSelected', { count: selected.length })
      }
      submitDisabled={!selected.length}
      busy={saving}
    >
      <p className="gpt-import-endpoint">
        <span>{t('settings.modelSettings.gptRequestUrl')}</span>
        <code dir="ltr">{openAiBaseUrl}/models</code>
      </p>
      <label className="settings-form-field">
        {t('settings.decisionSettings.apiKey')}
        <Input
          variant="secondary"
          type="password"
          autoComplete="new-password"
          disabled={saving}
          value={usingSaved ? '••••••••••••' : (key ?? '')}
          onFocus={(event) => {
            if (usingSaved) event.target.select();
          }}
          onChange={(event) => {
            setModels(undefined);
            setSelected([]);
            setKey(event.target.value.replaceAll('•', ''));
          }}
        />
      </label>
      {usingSaved && <small>{t('settings.modelSettings.savedGptKey')}</small>}
      {hasKey && !models && !error && (
        <p role="status">
          <LoadingLabel>{t('settings.modelSettings.loadingGpt')}</LoadingLabel>
        </p>
      )}
      {models &&
        (models.length ? (
          <div
            role="group"
            aria-label={t('settings.modelSettings.gptModels')}
            className="gpt-model-options"
          >
            {models.map((id) => {
              const added = openAi.some((item) => item.model === id);
              return (
                <Checkbox
                  key={id}
                  isSelected={added || selected.includes(id)}
                  isDisabled={added || saving}
                  onChange={(checked) =>
                    setSelected((current) =>
                      checked ? [...current, id] : current.filter((value) => value !== id),
                    )
                  }
                >
                  <Checkbox.Content className="gpt-model-option">
                    <Checkbox.Control>
                      <Checkbox.Indicator />
                    </Checkbox.Control>
                    <Label>
                      <span>{id}</span>
                      {added && <small>{t('settings.modelSettings.gptAlreadyAdded')}</small>}
                    </Label>
                  </Checkbox.Content>
                </Checkbox>
              );
            })}
          </div>
        ) : (
          <FeedbackToast blocking>{t('settings.modelSettings.gptEmpty')}</FeedbackToast>
        ))}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {error && !models && (
        <button className="pill" type="button" onClick={() => setAttempt(attempt + 1)}>
          {t('settings.modelSettings.gptRetry')}
        </button>
      )}
    </SettingsFormView>
  );
}
