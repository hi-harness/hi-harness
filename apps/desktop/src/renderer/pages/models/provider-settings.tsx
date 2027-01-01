import { useState } from 'react';
import type {
  ChatProfile,
  ConfiguredProviderModel,
  RuntimeKind,
  ConfiguredModelProvider,
  ProviderCatalogDiscoveryResult,
  ModelProviderPreset,
} from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import { SettingsFieldGroup } from '../settings/settings-field-group.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { Icon } from '../../ui/components.js';
import { HoverPopover, useRowPopover } from '../../ui/hover-popover.js';
import {
  capacity,
  compatibilityLabel,
  ModelDetailsDialog,
  RuntimeSettingsLink,
  summarizeProviderCompatibility,
} from './model-compatibility-badges.js';
import { ProviderForm } from './provider-form.js';
import {
  discoverFailure,
  modelFailure,
  providerInput,
  saveProvider,
} from './use-model-settings.js';
import './provider-settings.css';

export function ProviderSettings({
  providers,
  presets,
  profiles,
  onOpenRuntime,
  onChanged,
}: {
  providers: readonly ConfiguredModelProvider[];
  presets: readonly ModelProviderPreset[];
  profiles: readonly ChatProfile[];
  onOpenRuntime?: ((kind?: RuntimeKind) => void) | undefined;
  onChanged(): Promise<void>;
}) {
  const menuFor = useRowPopover();
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const [details, setDetails] = useState<{
    provider: ConfiguredModelProvider;
    model?: ConfiguredProviderModel;
  }>();
  const [editing, setEditing] = useState<{
    saved?: ConfiguredModelProvider;
    catalog?: ProviderCatalogDiscoveryResult;
  }>();
  const [removing, setRemoving] = useState<ConfiguredModelProvider>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function update(action: () => Promise<void>, formatError = modelFailure) {
    setBusy(true);
    setError('');
    try {
      await action();
      await onChanged();
    } catch (failure) {
      setError(formatError(failure));
    } finally {
      setBusy(false);
      setRemoving(undefined);
    }
  }
  const addButton = (
    <button type="button" disabled={busy} className="pill primary" onClick={() => setEditing({})}>
      {t('providers.add')}
    </button>
  );
  const body = (
    <>
      {!providers.length && <p>{t('providers.empty')}</p>}
      {providers.map((provider) => {
        const summary = summarizeProviderCompatibility(provider, profiles);
        const open = expanded.has(provider.id);
        const menuLabel = t('settings.modelSettings.moreActions', { name: provider.name });
        const edit = () => setEditing({ saved: provider });
        const refresh = () =>
          update(async () => {
            const result = await client.discoverProviderCatalog({
              providerConfigId: provider.id,
              protocol: provider.preferredProtocol ?? provider.endpoints[0]!.protocol,
            });
            if (result.revision !== undefined && result.revision !== provider.revision + 1) {
              await onChanged();
              throw new Error('conflict');
            }
            setEditing({
              saved: { ...provider, revision: result.revision ?? provider.revision },
              catalog: result,
            });
          }, discoverFailure);
        return (
          <article key={provider.id} className="provider-row">
            <header>
              <button
                type="button"
                className="model-row-edit"
                aria-haspopup="dialog"
                disabled={busy}
                onClick={edit}
              >
                <strong>{provider.name}</strong>
              </button>
              <div className="provider-summary">
                {provider.presetUnavailable && (
                  <span className="provider-warning">{t('providers.missing')} · </span>
                )}
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => setDetails({ provider })}
                >
                  {summary.enabledCount > 0 &&
                    t('providers.enabledCount', {
                      enabled: summary.enabledCount,
                      total: summary.totalCount,
                    }) + ' · '}
                  {compatibilityLabel(summary)}
                </button>
                <RuntimeSettingsLink summary={summary} onOpenRuntime={onOpenRuntime} />
              </div>
              <HoverPopover
                {...menuFor(provider.id)}
                kind="menu"
                label={menuLabel}
                className="provider-menu"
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
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        close();
                        void refresh();
                      }}
                    >
                      <Icon name="refresh" />
                      {t('providers.refresh')}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        close();
                        edit();
                      }}
                    >
                      <Icon name="edit" />
                      {t('providers.edit')}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="provider-warning"
                      onClick={() => {
                        close();
                        setRemoving(provider);
                      }}
                    >
                      <Icon name="trash" />
                      {t('settings.modelSettings.delete')}
                    </button>
                  </>
                )}
              </HoverPopover>
            </header>
            {(open ? provider.models : provider.models.slice(0, 3)).map((model) => (
              <div className="provider-line provider-model" key={model.id}>
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => setDetails({ provider, model })}
                >
                  <span>
                    {model.name}
                    {model.name !== model.model && <small> · {model.model}</small>}
                  </span>
                  {!!model.resolvedMetadata?.contextWindow && (
                    <small>{capacity(model.resolvedMetadata.contextWindow)}</small>
                  )}
                </button>
                <UiSwitch
                  checked={model.enabled}
                  disabled={busy}
                  aria-label={t('providers.enable', { model: model.name })}
                  onClick={() =>
                    update(async () => {
                      const input = providerInput(provider);
                      await saveProvider({
                        ...input,
                        models: input.models.map((m) =>
                          m.id === model.id ? { ...m, enabled: !model.enabled } : m,
                        ),
                      });
                    })
                  }
                />
              </div>
            ))}
            {provider.models.length > 3 && (
              <button
                type="button"
                className="provider-expand"
                aria-expanded={open}
                onClick={() =>
                  setExpanded((current) => {
                    const next = new Set(current);
                    if (open) next.delete(provider.id);
                    else next.add(provider.id);
                    return next;
                  })
                }
              >
                {open
                  ? t('providers.showFewer') + ' ↑'
                  : t(provider.models.length === 4 ? 'providers.showOne' : 'providers.showMore', {
                      count: provider.models.length - 3,
                    }) + ' ↓'}
              </button>
            )}
          </article>
        );
      })}
      {details && (
        <ModelDetailsDialog
          {...details}
          profiles={profiles}
          onOpenRuntime={onOpenRuntime}
          onClose={() => setDetails(undefined)}
        />
      )}
      {editing && (
        <ProviderForm
          saved={editing.saved}
          presets={presets}
          initialCatalog={editing.catalog}
          onClose={() => setEditing(undefined)}
          onChanged={onChanged}
          onSaved={onChanged}
        />
      )}
      {removing && (
        <SettingsFormDialog
          title={t('settings.modelSettings.confirmDeletion')}
          onClose={() => setRemoving(undefined)}
          submitLabel={t('settings.modelSettings.delete')}
          submitVariant="danger"
          busy={busy}
          onSubmit={() =>
            update(async () => {
              await client.deleteConfiguredModelProvider(removing.id, removing.revision);
            })
          }
        >
          <p>{t('providers.confirm', { name: removing.name })}</p>
        </SettingsFormDialog>
      )}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </>
  );
  return (
    <SettingsFieldGroup
      title={t('providers.title')}
      cardClassName="settings-form-group provider-settings-card"
      headingInside
      actions={addButton}
    >
      {body}
    </SettingsFieldGroup>
  );
}
