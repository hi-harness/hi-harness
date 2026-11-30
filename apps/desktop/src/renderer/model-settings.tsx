import { t } from './locale.js';
import { LoadingLabel } from './loading.js';
import { useEffect, useState } from 'react';
import type { RuntimeModelConfiguration, RuntimeModelProtocol } from '@hh/contracts';
import { client } from './chat-client.js';
import { GptModelImport } from './gpt-model-import.js';
import { UiSelect } from './ui-select.js';

const failure = (error: unknown) => {
  const code = error instanceof Error ? error.message : '';
  return code === 'conflict'
    ? t('settings.modelSettings.theConfigurationChangedOrThe')
    : code === 'unauthenticated'
      ? t('settings.modelSettings.signInAgainToConfigure')
      : code === 'forbidden'
        ? t('settings.modelSettings.thisAccountLacksAccessTo')
        : code === 'invalid_request'
          ? t('settings.modelSettings.checkTheModelNameProtocol')
          : t('settings.modelSettings.theActionIsUnconfirmedReopen');
};
export function ModelSettingsPanel({
  protocols,
  onChanged,
  actionsOnly = false,
}: {
  protocols: readonly RuntimeModelProtocol[];
  onChanged(): void;
  actionsOnly?: boolean;
}) {
  const [items, setItems] = useState<RuntimeModelConfiguration[]>([]);
  const [importing, setImporting] = useState(false);
  const [editing, setEditing] = useState<RuntimeModelConfiguration | null>();
  const [pendingDelete, setPendingDelete] = useState<string>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  async function refresh() {
    setError('');
    try {
      setItems(await client.modelConfigurations());
    } catch (e) {
      setError(failure(e));
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  const title = t(
    actionsOnly ? 'settings.runtimeModels.configured' : 'settings.modelSettings.customModels',
  );
  return (
    <section className="model-settings embedded" aria-label={title}>
      <header className="model-settings-header">
        <h3>{title}</h3>
        <div className="model-settings-actions">
          <button
            className="pill"
            disabled={busy || importing || editing !== undefined}
            onClick={() => {
              setError('');
              setNotice('');
              setPendingDelete(undefined);
              setImporting(true);
            }}
          >
            {t('settings.modelSettings.importGpt')}
          </button>
          <button
            className="pill"
            disabled={busy || importing || editing !== undefined}
            onClick={() => {
              setEditing(null);
              setError('');
              setNotice('');
            }}
          >
            {t('settings.modelSettings.addModel')}
          </button>
        </div>
      </header>
      {error && (
        <p role="alert" className="runtime-error">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {importing && (
        <GptModelImport
          items={items}
          onCancel={() => setImporting(false)}
          onImported={async (count) => {
            setImporting(false);
            setNotice(t('settings.modelSettings.importedGptCount', { count }));
            onChanged();
            await refresh();
          }}
        />
      )}
      {editing !== undefined && (
        <ModelForm
          key={editing?.id ?? 'new'}
          value={editing}
          protocols={protocols}
          onCancel={() => setEditing(undefined)}
          onSaved={async () => {
            setEditing(undefined);
            await refresh();
            setNotice(t('settings.modelSettings.modelSaved'));
            onChanged?.();
          }}
        />
      )}
      {!actionsOnly &&
        !error &&
        !importing &&
        editing === undefined &&
        !items.some((item) => protocols.includes(item.protocol)) && (
          <p className="settings-empty">{t('settings.modelSettings.noCustomModelsYet')}</p>
        )}
      {!actionsOnly && (
        <div className="model-settings-list">
          {items
            .filter((item) => protocols.includes(item.protocol))
            .map((item) => (
              <article key={item.id} className="model-settings-row">
                <div>
                  <strong>{item.name}</strong>
                  <p>
                    {item.model} /{' '}
                    {item.protocol === 'responses' ? 'Responses' : 'Chat Completions'}
                  </p>
                  <small>
                    {item.baseUrl}
                    {item.hasApiKey ? t('settings.modelSettings.savedApiKey') : ''}
                  </small>
                </div>
                <div className="model-settings-actions">
                  <button
                    className="pill"
                    disabled={busy || importing || editing !== undefined}
                    onClick={() => {
                      setEditing(item);
                      setError('');
                      setNotice('');
                    }}
                  >
                    {t('settings.modelSettings.edit')}
                  </button>
                  {pendingDelete === item.id ? (
                    <>
                      <button
                        className="pill"
                        disabled={busy}
                        onClick={() => {
                          setBusy(true);
                          setError('');
                          void client
                            .deleteModelConfiguration(item.id, item.revision)
                            .then(async () => {
                              await refresh();
                              setPendingDelete(undefined);
                              onChanged?.();
                            })
                            .catch((e) => setError(failure(e)))
                            .finally(() => setBusy(false));
                        }}
                      >
                        {t('settings.modelSettings.confirmDeletion')}
                      </button>
                      <button
                        className="pill"
                        disabled={busy}
                        onClick={() => setPendingDelete(undefined)}
                      >
                        {t('settings.modelSettings.cancel')}
                      </button>
                    </>
                  ) : (
                    <button
                      className="pill"
                      disabled={busy || importing || editing !== undefined}
                      onClick={() => setPendingDelete(item.id)}
                    >
                      {t('settings.modelSettings.delete')}
                    </button>
                  )}
                </div>
              </article>
            ))}
        </div>
      )}
    </section>
  );
}
function ModelForm({
  value,
  protocols,
  onSaved,
  onCancel,
}: {
  value: RuntimeModelConfiguration | null;
  protocols: readonly RuntimeModelProtocol[];
  onSaved(): Promise<void>;
  onCancel(): void;
}) {
  const [name, setName] = useState(value?.name ?? ''),
    [model, setModel] = useState(value?.model ?? ''),
    [baseUrl, setBaseUrl] = useState(value?.baseUrl ?? '');
  const [protocol, setProtocol] = useState<RuntimeModelProtocol>(value?.protocol ?? protocols[0]!);
  const [key, setKey] = useState(''),
    [editingKey, setEditingKey] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [id] = useState(value?.id ?? crypto.randomUUID());
  return (
    <form
      className="account-form model-settings-form"
      onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        setError('');
        void client
          .saveModelConfiguration({
            id,
            expectedRevision: value?.revision ?? null,
            name: name.trim(),
            model: model.trim(),
            protocol,
            baseUrl: baseUrl.trim(),
            ...(editingKey ? { apiKey: key.trim() || null } : {}),
          })
          .then(onSaved)
          .catch((e) => setError(failure(e)))
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <h3>
        {value ? t('settings.modelSettings.editModel') : t('settings.modelSettings.addModel')}
      </h3>
      <label>
        {t('settings.modelSettings.displayName')}
        <input
          aria-label={t('settings.modelSettings.modelDisplayName')}
          value={name}
          required
          maxLength={256}
          disabled={busy}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {protocols.length > 1 && (
        <UiSelect
          label={t('settings.modelSettings.protocol')}
          accessibleLabel={t('settings.modelSettings.modelProtocol')}
          value={protocol}
          disabled={busy}
          onChange={(value) => setProtocol(value as RuntimeModelProtocol)}
          options={protocols.map((protocol) => ({
            value: protocol,
            label: protocol === 'responses' ? 'Responses' : 'Chat Completions',
          }))}
        />
      )}
      <label>
        {t('settings.modelSettings.serviceUrl')}
        <input
          aria-label={t('settings.modelSettings.modelServiceUrl')}
          value={baseUrl}
          type="url"
          placeholder="https://api.example.com/v1"
          required
          disabled={busy}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
      </label>
      <label>
        {t('settings.modelSettings.modelId')}
        <input
          aria-label={t('settings.modelSettings.modelId')}
          value={model}
          required
          maxLength={256}
          placeholder={t('settings.modelSettings.modelIdFromTheProvider')}
          disabled={busy}
          onChange={(e) => setModel(e.target.value)}
        />
      </label>
      <label>
        API Key
        <input
          aria-label={t('settings.modelSettings.modelApiKey')}
          type="password"
          autoComplete="new-password"
          value={value?.hasApiKey && !editingKey ? '••••••••••••' : key}
          disabled={busy}
          placeholder="API Key"
          onFocus={(e) => {
            if (value?.hasApiKey && !editingKey) e.target.select();
          }}
          onChange={(e) => {
            setKey(!editingKey ? e.target.value.replaceAll('•', '') : e.target.value);
            setEditingKey(true);
          }}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="model-settings-actions">
        <button type="submit" className="pill" disabled={busy}>
          {busy ? (
            <LoadingLabel>{t('settings.modelSettings.saving')}</LoadingLabel>
          ) : (
            t('settings.modelSettings.saveModel')
          )}
        </button>
        <button className="pill" type="button" disabled={busy} onClick={onCancel}>
          {t('settings.modelSettings.cancel')}
        </button>
      </div>
    </form>
  );
}
