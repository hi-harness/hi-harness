import { useResultToast } from './result-toast.js';
import { desktopLanguage, t } from './locale.js';
import { SettingsFormDialog } from './settings-form-dialog.js';
import { useEffect, useRef, useState } from 'react';
import { Icon } from './components.js';
import { HoverPopover, useRowPopover } from './hover-popover.js';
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
export function RuntimeConversationModels({
  title,
  description,
  label,
  value,
  options,
  placeholder,
  disabled,
  busy,
  error,
  nextRunNote,
  onSave,
}: {
  title: string;
  description: string;
  label: string;
  value: string;
  options: readonly { value: string; label: string; detail?: string; disabled?: boolean }[];
  placeholder: string;
  disabled: boolean;
  busy: boolean;
  error: string;
  nextRunNote: string;
  onSave(key: string): Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string>();
  const { showToast, toast } = useResultToast();
  const selected = options.find((option) => option.value === value);
  const available = options.some((option) => !option.disabled);
  const canSave =
    draft !== undefined &&
    draft !== value &&
    options.some((option) => option.value === draft && !option.disabled);
  return (
    <section className="runtime-conversation-models settings-group" aria-label={title}>
      <header className="model-settings-header">
        <div>
          <h2>{title}</h2>
          <p>{description}</p>
        </div>
        <button
          type="button"
          className="pill"
          aria-haspopup="dialog"
          disabled={disabled || busy || !available}
          onClick={() => setDraft(value)}
        >
          {t(value ? 'settings.modelSettings.edit' : 'settings.decisionSettings.configure')}
        </button>
      </header>
      <dl className="model-configuration-summary">
        <dt>{t('desktop.chat.model')}</dt>
        <dd>
          {selected?.label ??
            (available ? t('settings.decisionSettings.unconfigured') : placeholder)}
        </dd>
      </dl>
      {draft === undefined && error && (
        <p role="alert" className="runtime-error">
          {error}
        </p>
      )}
      {draft === undefined && nextRunNote && <p className="run-muted">{nextRunNote}</p>}
      {draft !== undefined && (
        <SettingsFormDialog
          title={title}
          onClose={() => setDraft(undefined)}
          submitLabel={t('desktop.action.save')}
          submitDisabled={disabled || !canSave}
          busy={busy}
          onSubmit={async () => {
            if (canSave && (await onSave(draft))) {
              setDraft(undefined);
              showToast(t('settings.modelSettings.modelSaved'));
            }
          }}
        >
          <UiSelect
            label={t('desktop.chat.model')}
            accessibleLabel={label}
            value={draft}
            options={options}
            placeholder={placeholder}
            disabled={busy || disabled}
            onChange={setDraft}
          />
          <p>{description}</p>
          {nextRunNote && <p className="run-muted">{nextRunNote}</p>}
          {error && <p role="alert">{error}</p>}
        </SettingsFormDialog>
      )}
      {toast}
    </section>
  );
}

export function ModelSettingsPanel({
  protocols,
  onChanged,
  actionsOnly = false,
  providerFirst = false,
}: {
  protocols: readonly RuntimeModelProtocol[];
  onChanged(): void;
  actionsOnly?: boolean;
  providerFirst?: boolean;
}) {
  const [items, setItems] = useState<RuntimeModelConfiguration[]>([]);
  const [importing, setImporting] = useState(false);
  const [editing, setEditing] = useState<RuntimeModelConfiguration | null>();
  const [pendingDelete, setPendingDelete] = useState<RuntimeModelConfiguration>();
  const menuFor = useRowPopover();
  const addButton = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const { showToast, toast } = useResultToast();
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
  async function remove(item: RuntimeModelConfiguration) {
    setBusy(true);
    setError('');
    try {
      await client.deleteModelConfiguration(item.id, item.revision);
      setItems((current) => current.filter((model) => model.id !== item.id));
      await refresh();
      onChanged();
      // The More button for the deleted model is gone when the dialog closes.
      requestAnimationFrame(() => addButton.current?.focus({ preventScroll: true }));
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
      setPendingDelete(undefined);
    }
  }
  const title = t(
    actionsOnly ? 'settings.runtimeModels.configured' : 'settings.modelSettings.customModels',
  );
  return (
    <section
      className={actionsOnly ? 'model-settings embedded' : 'model-settings settings-group'}
      aria-label={title}
    >
      <header className="model-settings-header">
        {actionsOnly ? <h3>{title}</h3> : <h2>{title}</h2>}
        <div className="model-settings-actions">
          <button
            className="pill"
            disabled={busy}
            onClick={() => {
              setError('');
              setImporting(true);
            }}
          >
            {t('settings.modelSettings.importGpt')}
          </button>
          <button
            ref={addButton}
            className="pill"
            disabled={busy}
            onClick={() => {
              setEditing(null);
              setError('');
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
      {toast}
      {importing && (
        <GptModelImport
          items={items}
          onCancel={() => setImporting(false)}
          onImported={async (count) => {
            setImporting(false);
            showToast(t('settings.modelSettings.importedGptCount', { count }));
            onChanged();
            await refresh();
          }}
        />
      )}
      {editing !== undefined && (
        <ModelForm
          key={editing?.id ?? 'new'}
          value={editing}
          providerFirst={providerFirst}
          protocols={protocols}
          onCancel={() => setEditing(undefined)}
          onSaved={async () => {
            setEditing(undefined);
            await refresh();
            showToast(t('settings.modelSettings.modelSaved'));
            onChanged?.();
          }}
        />
      )}
      {!actionsOnly && !error && !items.some((item) => protocols.includes(item.protocol)) && (
        <p className="settings-empty">{t('settings.modelSettings.noCustomModelsYet')}</p>
      )}
      {!actionsOnly && (
        <div className="model-settings-list">
          {items
            .filter((item) => protocols.includes(item.protocol))
            .map((item) => {
              const menuLabel = t('settings.modelSettings.moreActions', { name: item.name });
              return (
                <article key={item.id} className="model-settings-row">
                  <button
                    type="button"
                    className="model-row-edit"
                    aria-haspopup="dialog"
                    aria-label={t('settings.modelSettings.editNamedModel', { name: item.name })}
                    aria-describedby={`model-summary-${item.id}`}
                    disabled={busy}
                    onClick={(event) => {
                      event.currentTarget.focus({ preventScroll: true });
                      setError('');
                      setEditing(item);
                    }}
                  >
                    <strong>{item.name}</strong>
                    <span id={`model-summary-${item.id}`}>
                      <span>
                        {item.model} /{' '}
                        {item.protocol === 'responses' ? 'Responses' : 'Chat Completions'}
                      </span>
                      <small>
                        {item.baseUrl}
                        {item.hasApiKey ? t('settings.modelSettings.savedApiKey') : ''}
                      </small>
                    </span>
                  </button>
                  <HoverPopover
                    {...menuFor(item.id)}
                    kind="menu"
                    label={menuLabel}
                    className="model-actions-popover"
                    trigger={
                      <button
                        type="button"
                        className="icon-button model-row-more"
                        aria-label={menuLabel}
                        disabled={busy}
                      >
                        <Icon name="more" />
                      </button>
                    }
                  >
                    {(close) => (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          close();
                          setError('');
                          setPendingDelete(item);
                        }}
                      >
                        <Icon name="trash" />
                        {t('settings.modelSettings.delete')}
                      </button>
                    )}
                  </HoverPopover>
                </article>
              );
            })}
        </div>
      )}
      {pendingDelete && (
        <SettingsFormDialog
          className="model-delete-dialog"
          title={t('settings.modelSettings.confirmDeletion')}
          onClose={() => setPendingDelete(undefined)}
          submitLabel={t('settings.modelSettings.delete')}
          busy={busy}
          onSubmit={() => remove(pendingDelete)}
        >
          <p>{t('settings.modelSettings.deleteNamedModel', { name: pendingDelete.name })}</p>
        </SettingsFormDialog>
      )}
    </section>
  );
}
function ModelForm({
  value,
  providerFirst,
  protocols,
  onSaved,
  onCancel,
}: {
  value: RuntimeModelConfiguration | null;
  providerFirst: boolean;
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
  const zh = desktopLanguage() !== 'en';
  const manual = zh ? '自定义兼容服务' : 'Custom compatible service';
  const presets = [
    { name: 'OpenAI', url: 'https://api.openai.com/v1', protocol: 'responses' },
    { name: 'xAI', url: 'https://api.x.ai/v1', protocol: 'responses' },
    { name: 'DeepSeek', url: 'https://api.deepseek.com/v1', protocol: 'chat-completions' },
    { name: 'SiliconFlow', url: 'https://api.siliconflow.cn/v1', protocol: 'chat-completions' },
  ].filter((p) => protocols.some((protocol) => protocol === p.protocol));
  const [provider, setProvider] = useState(presets[0]?.url ?? 'custom');
  const [ids, setIds] = useState<string[]>();
  const url = provider === 'custom' ? baseUrl : provider;
  const [id] = useState(value?.id ?? crypto.randomUUID());
  async function submit() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await client.saveModelConfiguration({
        id,
        expectedRevision: value?.revision ?? null,
        name: name.trim(),
        model: model.trim(),
        protocol,
        baseUrl: !value && providerFirst ? url.trim() : baseUrl.trim(),
        ...(editingKey ? { apiKey: key.trim() || null } : {}),
      });
      await onSaved();
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  }
  if (!value && providerFirst)
    return (
      <SettingsFormDialog
        title={t('settings.modelSettings.addModel')}
        onClose={onCancel}
        busy={busy}
        onSubmit={async () => {
          if (ids) {
            await submit();
            return;
          }
          setBusy(true);
          setError('');
          try {
            const catalog = await client.discoverGptModels({ baseUrl: url, apiKey: key.trim() });
            if (catalog.length) setIds(catalog);
            else setError(zh ? '该供应商没有返回可选模型。' : 'No available models.');
          } catch {
            setError(t('settings.modelSettings.gptDiscoveryFailed'));
          } finally {
            setBusy(false);
          }
        }}
        submitDisabled={!key.trim() || !url.trim() || Boolean(ids && !model)}
        submitLabel={
          ids
            ? t('settings.modelSettings.saveModel')
            : zh
              ? '验证 Key 并获取模型'
              : 'Verify key and get models'
        }
      >
        <UiSelect
          label={zh ? '供应商' : 'Provider'}
          value={provider}
          disabled={busy}
          options={[
            ...presets.map((p) => ({ label: p.name, value: p.url })),
            { label: manual, value: 'custom' },
          ]}
          onChange={(next) => {
            setProvider(next);
            setBaseUrl(next === 'custom' ? '' : next);
            setKey('');
            setModel('');
            setName('');
            setIds(undefined);
            setError('');
            setProtocol(
              (presets.find((p) => p.url === next)?.protocol as RuntimeModelProtocol) ??
                protocols[0]!,
            );
          }}
        />
        <label className="settings-form-field">
          <span className="settings-key-heading">
            API Key{' '}
            {provider === 'https://api.openai.com/v1' && (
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
          <input
            type="password"
            autoComplete="new-password"
            required
            disabled={busy}
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              setEditingKey(true);
              setIds(undefined);
              setModel('');
              setError('');
            }}
          />
        </label>

        {provider === 'custom' && (
          <>
            <label className="settings-form-field">
              {t('settings.modelSettings.serviceUrl')}
              <input
                type="url"
                required
                disabled={busy}
                value={baseUrl}
                onChange={(e) => {
                  setBaseUrl(e.target.value);
                  setIds(undefined);
                  setModel('');
                }}
              />
            </label>
            {protocols.length > 1 && (
              <UiSelect
                label={t('settings.modelSettings.protocol')}
                value={protocol}
                options={protocols.map((p) => ({ label: p, value: p }))}
                disabled={busy}
                onChange={(v) => setProtocol(v as RuntimeModelProtocol)}
              />
            )}
          </>
        )}
        {ids && (
          <UiSelect
            label={t('settings.modelSettings.modelId')}
            value={model}
            disabled={busy}
            options={ids.map((id) => ({ label: id, value: id }))}
            onChange={(id) => {
              setModel(id);
              setName(id);
            }}
          />
        )}
        {error && <p role="alert">{error}</p>}
      </SettingsFormDialog>
    );
  return (
    <SettingsFormDialog
      title={t(value ? 'settings.modelSettings.editModel' : 'settings.modelSettings.addModel')}
      onClose={onCancel}
      onSubmit={submit}
      submitLabel={t(busy ? 'settings.modelSettings.saving' : 'settings.modelSettings.saveModel')}
      submitDisabled={!name.trim() || !model.trim() || !baseUrl.trim()}
      busy={busy}
    >
      <label className="settings-form-field">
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
      <label className="settings-form-field">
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
      <label className="settings-form-field">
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
      <label className="settings-form-field">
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
    </SettingsFormDialog>
  );
}
