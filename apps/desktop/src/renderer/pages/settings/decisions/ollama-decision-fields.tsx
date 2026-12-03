import { FeedbackToast } from '../../../ui/result-toast.js';
import { useEffect, useState } from 'react';
import { Input } from '@heroui/react/input';
import { client } from '../../../host/chat-client.js';
import { t } from '../../../i18n/locale.js';
import { UiSelect } from '../../../ui/ui-select.js';

export function OllamaDecisionFields({
  endpoint,
  model,
  busy,
  update,
  onReady,
}: {
  endpoint: string;
  model: string;
  busy: boolean;
  onReady(ready: boolean): void;
  update(value: { model: string; endpoint?: string }): void;
}) {
  const [catalog, setCatalog] = useState<{ endpoint: string; models?: string[] }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!endpoint) return;
    let current = true;
    const timer = setTimeout(() => {
      void client.ollamaDecisionModels(endpoint).then(
        (models) => {
          if (current) setCatalog({ endpoint, models });
        },
        () => {
          if (current) setCatalog({ endpoint });
        },
      );
    }, 350);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [endpoint, attempt]);
  const result = catalog?.endpoint === endpoint ? catalog : undefined;
  const models = result?.models ?? [];
  const ready = models.includes(model);
  useEffect(() => {
    onReady(ready);
    return () => onReady(false);
  }, [ready, onReady]);
  return (
    <>
      <label className="settings-form-field">
        {t('settings.ollama.address')}
        <Input
          variant="secondary"
          type="url"
          required
          value={endpoint}
          disabled={busy}
          onChange={(e) => {
            setCatalog(undefined);
            update({ endpoint: e.target.value, model: '' });
          }}
        />
      </label>
      <UiSelect
        label={t('settings.decisionSettings.decisionModel')}
        value={models.includes(model) ? model : ''}
        required
        disabled={busy || !models.length}
        options={models.map((name) => ({ value: name, label: name }))}
        onChange={(model) => update({ model })}
      />
      {endpoint && result && !result.models && (
        <FeedbackToast blocking>{t('settings.ollama.failed')}</FeedbackToast>
      )}
      {endpoint && result?.models && !models.length && (
        <FeedbackToast blocking>{t('settings.ollama.empty')}</FeedbackToast>
      )}
      {endpoint && (!result || models.length > 0) && (
        <small role="status">
          {t(!result ? 'settings.ollama.loading' : 'settings.ollama.verifyHint')}
        </small>
      )}
      {result && (
        <button
          className="pill"
          type="button"
          disabled={busy}
          onClick={() => {
            setCatalog(undefined);
            setAttempt((n) => n + 1);
          }}
        >
          {t('settings.ollama.refresh')}
        </button>
      )}
    </>
  );
}
