import { Button } from '@heroui/react/button';
import { SettingsChoice } from '../settings/settings-choice.js';
import { SettingsFormRow } from '../settings/settings-form-row.js';
import { Input } from '@heroui/react/input';
import { SetupModelCheck } from '../onboarding/setup-model-card.js';
import { FeedbackToast, useResultToast } from '../../ui/result-toast.js';
import { t } from '../../i18n/locale.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { SettingsFieldGroup } from '../settings/settings-field-group.js';
import { useRef, useState } from 'react';
import { Icon } from '../../ui/components.js';
import { HoverPopover, useRowPopover } from '../../ui/hover-popover.js';
import type {
  LegacyRuntimeModelProtocol,
  RuntimeKind,
  ModelCatalogEntry,
  RuntimeModelConfiguration,
  RuntimeModelProtocol,
} from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { windowsHost } from '../../host/desktop-bridge.js';
import { GptModelImport } from './gpt-model-import.js';
import { UiSelect } from '../../ui/ui-select.js';
import { ProviderSettings } from './provider-settings.js';
import { protocolNames } from './model-compatibility-badges.js';
import {
  type loadSettings,
  modelFailure as failure,
  useModelScope,
  useModelSettings,
} from './use-model-settings.js';
import { LoadingLabel } from '../../ui/loading.js';

export function RuntimeConversationModels({
  goalTitle,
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
  goalTitle: string | undefined;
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
  const { showToast, toast } = useResultToast();
  if (!goalTitle) return null;
  const selected = options.find((option) => option.value === value);
  return (
    <SettingsFieldGroup
      title={t('settings.models.conversationGroup')}
      cardClassName="settings-form-group settings-rows-card runtime-conversation-models"
    >
      <SettingsFormRow
        label={goalTitle}
        description={nextRunNote || t('settings.models.conversationHelp')}
        action={
          <SettingsChoice
            label={label}
            value={value}
            options={options}
            placeholder={placeholder}
            disabled={disabled || busy || !options.some((option) => !option.disabled)}
            leading={<SetupModelCheck ready={Boolean(selected && !selected.disabled && !error)} />}
            onChange={async (key) => {
              if (await onSave(key)) showToast(t('settings.modelSettings.modelSaved'));
            }}
          />
        }
      />
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {toast}
    </SettingsFieldGroup>
  );
}

interface ModelSettingsProps {
  onChanged(): void;
  onOpenRuntime?: ((kind?: RuntimeKind) => void) | undefined;
}

export function ModelSettingsPanel(props: ModelSettingsProps) {
  const scope = useModelScope();
  return <ModelSettings key={scope} {...props} />;
}

function ModelSettings({ onChanged, onOpenRuntime }: ModelSettingsProps) {
  const { data, error, refresh, changed } = useModelSettings(onChanged);
  if (data)
    return <ModelSettingsContent data={data} onChanged={changed} onOpenRuntime={onOpenRuntime} />;
  return (
    <SettingsFieldGroup
      title={t('providers.title')}
      cardClassName="settings-form-group provider-settings-card"
      headingInside
    >
      {error ? (
        <>
          <FeedbackToast blocking>{error}</FeedbackToast>
          <button type="button" className="pill" onClick={() => refresh()}>
            {t('desktop.modelPicker.retry')}
          </button>
        </>
      ) : (
        <LoadingLabel>{t('settings.harnessSettings.loading')}</LoadingLabel>
      )}
    </SettingsFieldGroup>
  );
}

export function ModelSettingsContent({
  data,
  onChanged,
  onOpenRuntime,
}: {
  onOpenRuntime?: ModelSettingsProps['onOpenRuntime'];
  data: Awaited<ReturnType<typeof loadSettings>>;
  onChanged(): Promise<void>;
}) {
  return (
    <>
      {!data.legacy && (
        <ProviderSettings {...data} onChanged={onChanged} onOpenRuntime={onOpenRuntime} />
      )}
      <LegacyModels items={data.items} legacy={data.legacy} onChanged={onChanged} />
    </>
  );
}

export const legacyProtocols: readonly LegacyRuntimeModelProtocol[] = [
  'responses',
  'chat-completions',
];
type LegacyModel = RuntimeModelConfiguration & { protocol: LegacyRuntimeModelProtocol };

function LegacyModels({
  items,
  legacy,
  onChanged,
}: {
  items: RuntimeModelConfiguration[];
  legacy: boolean;
  onChanged(): Promise<void>;
}) {
  const [importing, setImporting] = useState(false);
  const [editing, setEditing] = useState<LegacyModel | null>();
  const [pendingDelete, setPendingDelete] = useState<RuntimeModelConfiguration>();

  const menuFor = useRowPopover();
  const addButton = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const { showToast, toast } = useResultToast();
  async function remove(item: RuntimeModelConfiguration) {
    setBusy(true);
    setError('');
    try {
      await client.deleteModelConfiguration(item.id, item.revision);
      await onChanged();
      // The More button for the deleted model is gone when the dialog closes.
      requestAnimationFrame(() => addButton.current?.focus({ preventScroll: true }));
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
      setPendingDelete(undefined);
    }
  }
  const configuredItems = items.filter((item): item is LegacyModel =>
    legacyProtocols.some((p) => p === item.protocol),
  );
  if (!legacy && !configuredItems.length) return null;
  const title = t(legacy ? 'settings.modelSettings.customModels' : 'providers.legacy');
  const actions = legacy && (
    <>
      <button
        type="button"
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
        type="button"
        ref={addButton}
        className="pill primary"
        disabled={busy}
        onClick={() => {
          setEditing(null);
          setError('');
        }}
      >
        {t('settings.modelSettings.addModel')}
      </button>
    </>
  );
  const content = (
    <>
      {error && <FeedbackToast blocking>{error}</FeedbackToast>}
      {toast}
      {importing && (
        <GptModelImport
          items={items}
          onCancel={() => setImporting(false)}
          onImported={async (count) => {
            setImporting(false);
            showToast(t('settings.modelSettings.importedGptCount', { count }));
            await onChanged();
          }}
        />
      )}
      {editing !== undefined && (
        <ModelForm
          key={editing?.id ?? 'new'}
          value={editing}
          allowContext={!legacy}
          protocols={legacyProtocols}
          onCancel={() => setEditing(undefined)}
          onSaved={async () => {
            setEditing(undefined);
            await onChanged();
            showToast(t('settings.modelSettings.modelSaved'));
          }}
        />
      )}
      {!error && configuredItems.length === 0 && (
        <p className="settings-empty">{t('settings.modelSettings.noCustomModelsYet')}</p>
      )}
      <div className="model-settings-list">
        {configuredItems.map((item) => {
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
                    {item.model} / {protocolNames[item.protocol]}
                    {item.contextWindow &&
                      ' / ' + t('providers.contextWindow') + ' ' + item.contextWindow}
                    {item.maxOutputTokens !== undefined &&
                      ' / ' +
                        t('settings.modelSettings.maxOutputTokensSummary', {
                          count: item.maxOutputTokens,
                        })}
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
    </>
  );
  return (
    <SettingsFieldGroup
      title={title}
      cardClassName="model-settings"
      headingInside
      actions={actions && <div className="model-settings-actions">{actions}</div>}
    >
      {content}
    </SettingsFieldGroup>
  );
}
/** Blank leaves the provider default; invalid input returns undefined. */
export function parseMaxOutputTokens(raw: string): number | null | undefined {
  const value = raw.trim();
  if (!value) return null;
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

export function MaxOutputTokensField({
  protocol,
  value,
  disabled,
  onChange,
}: {
  protocol: RuntimeModelProtocol;
  value: string;
  disabled?: boolean;
  onChange(value: string): void;
}) {
  const supported = protocol === 'responses';
  return (
    <label className="settings-form-field">
      {t('settings.modelSettings.maxOutputTokens')}
      <Input
        variant="secondary"
        aria-label={t('settings.modelSettings.maxOutputTokens')}
        type="number"
        inputMode="numeric"
        min={1}
        step={1}
        value={supported ? value : ''}
        placeholder={t('settings.modelSettings.maxOutputTokensPlaceholder')}
        disabled={Boolean(disabled) || !supported}
        onChange={(event) => onChange(event.target.value)}
      />
      <small className="settings-form-description">
        {t(
          supported
            ? 'settings.modelSettings.maxOutputTokensHelp'
            : 'settings.modelSettings.maxOutputTokensUnsupported',
        )}
      </small>
    </label>
  );
}

export function ModelForm({
  direct = false,
  allowContext = false,
  value,
  protocols,
  onSaved,
  onCancel,
}: {
  direct?: boolean;
  allowContext?: boolean;
  value: LegacyModel | null;
  protocols: readonly LegacyRuntimeModelProtocol[];
  onSaved(configurationId: string): Promise<void>;
  onCancel(): void;
}) {
  const [name, setName] = useState(value?.name ?? ''),
    [model, setModel] = useState(value?.model ?? ''),
    [baseUrl, setBaseUrl] = useState(value?.baseUrl ?? '');
  const [protocol, setProtocol] = useState<LegacyRuntimeModelProtocol>(
    value?.protocol ?? protocols[0]!,
  );
  const [maxOutputTokens, setMaxOutputTokens] = useState(
    value?.maxOutputTokens === undefined ? '' : String(value.maxOutputTokens),
  );
  const [key, setKey] = useState(''),
    [editingKey, setEditingKey] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [context, setContext] = useState(
    (value?.contextWindow ?? value?.metadataOverrides?.contextWindow)?.toString() ?? '',
  );
  const windowSize = parseMaxOutputTokens(context);
  const manual = protocol === 'responses' && !value;
  const canProbe = direct && !windowsHost();
  const [verified, setVerified] = useState(false);
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>();
  const [id] = useState(value?.id ?? crypto.randomUUID());
  const reenter =
    !!value?.hasApiKey &&
    !!value.baseUrl &&
    URL.canParse(baseUrl) &&
    new URL(value.baseUrl).origin !== new URL(baseUrl).origin;
  const limitSupported = protocol === 'responses';
  const limitInvalid =
    (limitSupported && parseMaxOutputTokens(maxOutputTokens) === undefined) ||
    (allowContext &&
      (windowSize === undefined ||
        (!!windowSize &&
          limitSupported &&
          (parseMaxOutputTokens(maxOutputTokens) ?? 0) >= windowSize)));
  async function submit() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await (direct ? client.saveModelProvider : client.saveModelConfiguration)({
        id,
        expectedRevision: value?.revision ?? null,
        ...(allowContext && { contextWindow: windowSize ?? null }),
        ...(allowContext &&
          !windowSize &&
          value?.metadataOverrides?.contextWindow && {
            metadataOverrides: Object.fromEntries(
              Object.entries(value.metadataOverrides).filter(([key]) => key !== 'contextWindow'),
            ),
          }),
        name: name.trim(),
        model: model.trim(),
        protocol,
        baseUrl: baseUrl.trim(),
        maxOutputTokens: limitSupported ? (parseMaxOutputTokens(maxOutputTokens) ?? null) : null,
        ...(editingKey ? { apiKey: key.trim() || null } : {}),
      });
      await onSaved(id);
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  }
  if (!value)
    return (
      <SettingsFormDialog
        title={t('settings.modelSettings.addModel')}
        onClose={onCancel}
        busy={busy}
        onSubmit={async () => {
          if (catalog || manual) {
            await submit();
            return;
          }
          setBusy(true);
          setError('');
          try {
            const models = await client.discoverModelCatalog({ baseUrl, apiKey: key.trim() });
            if (models.length) setCatalog(models);
            else setError(t('settings.modelSettings.noAvailableModels'));
          } catch {
            setError(t('settings.modelSettings.gptDiscoveryFailed'));
          } finally {
            setBusy(false);
          }
        }}
        submitDisabled={
          !key.trim() ||
          !baseUrl.trim() ||
          Boolean((catalog || manual) && !model.trim()) ||
          limitInvalid
        }
        submitLabel={
          catalog || manual
            ? t('settings.modelSettings.saveModel')
            : t('settings.modelSettings.verifyKeyAndGetModels')
        }
      >
        <label className="settings-form-field">
          {t('settings.decisionSettings.apiKey')}
          <Input
            variant="secondary"
            type="password"
            autoComplete="new-password"
            required
            disabled={busy}
            value={key}
            onChange={(e) => {
              setVerified(false);
              setKey(e.target.value);
              setEditingKey(true);
              setCatalog(undefined);
              if (!manual) setModel('');
              setError('');
            }}
          />
        </label>

        <label className="settings-form-field">
          {t('settings.modelSettings.serviceUrl')}
          <Input
            variant="secondary"
            type="url"
            required
            disabled={busy}
            value={baseUrl}
            onChange={(e) => {
              setVerified(false);
              setError('');
              setBaseUrl(e.target.value);
              setCatalog(undefined);
              if (!manual) setModel('');
            }}
          />
        </label>
        {protocols.length > 1 && (
          <UiSelect
            label={t('settings.modelSettings.protocol')}
            value={protocol}
            options={protocols.map((p) => ({ label: protocolNames[p], value: p }))}
            disabled={busy}
            onChange={(v) => {
              setVerified(false);
              setCatalog(undefined);
              setError('');
              setModel('');
              setProtocol(v as LegacyRuntimeModelProtocol);
            }}
          />
        )}
        {manual && (
          <>
            <label className="settings-form-field">
              {t('settings.modelSettings.modelId')}
              <Input
                variant="secondary"
                required
                disabled={busy}
                value={model}
                placeholder="Model ID"
                onChange={(e) => {
                  setModel(e.target.value);
                  setName(e.target.value);
                  setVerified(false);
                  setError('');
                }}
              />
            </label>
            {canProbe && (
              <div className="cr-actions">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  isDisabled={busy || !baseUrl.trim() || !key.trim() || !model.trim()}
                  onPress={async () => {
                    setBusy(true);
                    setError('');
                    setVerified(false);
                    try {
                      const result = await client.testResponses({
                        baseUrl: baseUrl.trim(),
                        apiKey: key.trim(),
                        model: model.trim(),
                      });
                      if (result.ok) setVerified(true);
                      else
                        setError(
                          result.httpStatus
                            ? 'HTTP ' +
                                result.httpStatus +
                                ' · ' +
                                t(
                                  [401, 403].includes(result.httpStatus)
                                    ? 'settings.remote.keyRejected'
                                    : 'settings.remote.checkEndpoint',
                                )
                            : t(
                                result.reason === 'network'
                                  ? 'settings.remote.network'
                                  : 'settings.remote.protocol',
                              ),
                        );
                    } catch {
                      setError(t('settings.remote.testFailed'));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {t('settings.remote.test')}
                </Button>
                <span role="status">
                  {error ? (
                    <span role="alert" style={{ color: 'var(--danger)' }}>
                      {error}
                    </span>
                  ) : (
                    t(verified ? 'settings.remote.verified' : 'settings.remote.probe')
                  )}
                </span>
              </div>
            )}
          </>
        )}
        {catalog && !manual && (
          <UiSelect
            label={t('settings.modelSettings.modelId')}
            value={model}
            disabled={busy}
            options={catalog.map(({ id, name }) => ({
              value: id,
              label: name,
              ...(name !== id && { detail: id }),
            }))}
            onChange={(id) => {
              setModel(id);
              setName(catalog.find((entry) => entry.id === id)?.name ?? id);
            }}
          />
        )}
        <MaxOutputTokensField
          protocol={protocol}
          value={maxOutputTokens}
          disabled={busy}
          onChange={setMaxOutputTokens}
        />
        {error && !(manual && canProbe) && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      </SettingsFormDialog>
    );
  return (
    <SettingsFormDialog
      title={t(value ? 'settings.modelSettings.editModel' : 'settings.modelSettings.addModel')}
      onClose={onCancel}
      onSubmit={submit}
      submitLabel={t(busy ? 'settings.modelSettings.saving' : 'settings.modelSettings.saveModel')}
      submitDisabled={
        !name.trim() || !model.trim() || !baseUrl.trim() || limitInvalid || (reenter && !key.trim())
      }
      busy={busy}
    >
      <label className="settings-form-field">
        {t('settings.modelSettings.displayName')}
        <Input
          variant="secondary"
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
          onChange={(value) => setProtocol(value as LegacyRuntimeModelProtocol)}
          options={protocols.map((protocol) => ({
            value: protocol,
            label: protocolNames[protocol],
          }))}
        />
      )}
      <label className="settings-form-field">
        {t('settings.modelSettings.serviceUrl')}
        <Input
          variant="secondary"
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
        <Input
          variant="secondary"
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
        {t('settings.decisionSettings.apiKey')}
        <Input
          variant="secondary"
          aria-label={t('settings.modelSettings.modelApiKey')}
          type="password"
          autoComplete="new-password"
          value={value?.hasApiKey && !editingKey ? '••••••••••••' : key}
          disabled={busy}
          placeholder={t('settings.decisionSettings.apiKey')}
          onFocus={(e) => {
            if (value?.hasApiKey && !editingKey) e.target.select();
          }}
          onChange={(e) => {
            setKey(!editingKey ? e.target.value.replaceAll('•', '') : e.target.value);
            setEditingKey(true);
          }}
        />
      </label>
      {reenter && (
        <p className="provider-warning" role="alert">
          {t('providers.reenter')}
        </p>
      )}
      {allowContext && (
        <label className="settings-form-field">
          {t('providers.contextWindow')}
          <Input
            variant="secondary"
            type="number"
            min={1}
            step={1}
            disabled={busy}
            value={context}
            placeholder={t('providers.auto')}
            onChange={(event) => setContext(event.target.value)}
          />
        </label>
      )}
      <MaxOutputTokensField
        protocol={protocol}
        value={maxOutputTokens}
        disabled={busy}
        onChange={setMaxOutputTokens}
      />
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </SettingsFormDialog>
  );
}
