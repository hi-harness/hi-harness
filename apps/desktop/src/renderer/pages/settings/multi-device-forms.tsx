import { useId, useState, type ReactNode } from 'react';
import { Button } from '@heroui/react/button';
import type {
  DirectAccessSettingsUpdate,
  DirectAccessStatusView,
  HubAccessSettingsUpdate,
  HubAccessStatusView,
} from '@hi-harness/contracts';
import { t, desktopLanguage } from '../../i18n/locale.js';
import { SettingsFormDialog } from './settings-form-dialog.js';
import { SettingsFormCopy } from './settings-form-row.js';
import { SelfSignedRoot } from './self-signed-root.js';
import { Icon } from '../../ui/components.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import { UiSelect } from '../../ui/ui-select.js';

export function ChannelActions({
  label,
  checked,
  toggle,
  configure,
}: {
  label: string;
  checked: boolean;
  toggle: (() => void) | undefined;
  configure: (() => void) | undefined;
}) {
  return (
    <div className="multi-device-actions">
      <UiSwitch checked={checked} aria-label={label} disabled={!toggle} onClick={toggle} />
      <Button
        className="multi-device-configure"
        variant="ghost"
        size="sm"
        aria-label={t('settings.devices.configureChannel', { channel: label })}
        aria-haspopup="dialog"
        isDisabled={!configure}
        onPress={() => configure?.()}
      >
        {t('settings.devices.configure')}
        <Icon name="chevron" />
      </Button>
    </div>
  );
}

type Save<T> = (input: T) => Promise<boolean>;
interface DialogProps {
  busy: boolean;
  onClose(): void;
  feedback: ReactNode;
  error(message: string): void;
}

interface DirectFormProps extends DialogProps {
  status: DirectAccessStatusView;
  save: Save<DirectAccessSettingsUpdate>;
}
export function ServiceNameForm({ status, busy, save, onClose, feedback }: DirectFormProps) {
  return (
    <SettingsFormDialog
      title={t('settings.devices.serviceName')}
      description={t('settings.devices.nameHint')}
      busy={busy}
      onClose={onClose}
      submitLabel={t('settings.devices.saveName')}
      onSubmit={async (form) => {
        const serviceName = String(new FormData(form).get('serviceName')).trim();
        await save({ serviceName });
      }}
    >
      <input
        name="serviceName"
        maxLength={64}
        aria-label={t('settings.devices.serviceName')}
        placeholder={status.computerName ?? status.hostName}
        defaultValue={status.serviceName}
        disabled={busy}
      />
      {feedback}
    </SettingsFormDialog>
  );
}

function hubOrigin(input: string) {
  const value = input.trim().replace(/\/$/, '');
  if (!value) return '';
  return value.includes('://') ? value : 'https://' + value;
}

export function HubSettingsForm({
  hub,
  busy,
  save,
  error,
  onClose,
  feedback,
}: DialogProps & {
  hub: HubAccessStatusView;
  save: Save<HubAccessSettingsUpdate>;
}) {
  const first = !hub.relayUrl;
  const [relayDraft, setRelayDraft] = useState<boolean>();
  const relayHintId = useId();
  const [cloudflareDraft, setCloudflareDraft] = useState<boolean>();
  const cloudflareHintId = useId();
  const [sameHub, setSameHub] = useState(true);
  const savedStun = sameHub ? hub.advanced?.stun : undefined;
  const supportsCloudflare = typeof hub.advanced?.cloudflareStun === 'boolean';
  const savedCloudflare = sameHub && hub.advanced?.cloudflareStun === true;
  const cloudflareStun = cloudflareDraft ?? savedCloudflare;
  const locked = hub.forceRelayLocked === true;
  const forceRelay = locked || (relayDraft ?? hub.forceRelay ?? false);
  async function submit(form: HTMLFormElement, enable: boolean) {
    const url = form.elements.namedItem('relayUrl') as HTMLInputElement;
    const token = form.elements.namedItem('hostToken') as HTMLInputElement;
    const relayUrl = hubOrigin(url.value);
    const hostToken = token.value.trim();
    if (!relayUrl || (!hostToken && (relayUrl !== hub.relayUrl || !hub.tokenConfigured))) {
      error(t('settings.devices.tokenRequired'));
      return;
    }

    const preference =
      typeof hub.forceRelay === 'boolean' && !locked && forceRelay !== hub.forceRelay
        ? { forceRelay }
        : {};
    const advanced: NonNullable<HubAccessSettingsUpdate['advanced']> = { ...preference };
    if (supportsCloudflare && !locked && cloudflareStun !== savedCloudflare)
      advanced.cloudflareStun = cloudflareStun;
    if (hub.advanced && !forceRelay) {
      const formData = new FormData(form);
      const host = String(formData.get('stunHost') ?? '').trim() || undefined;
      const port = Number(formData.get('stunPort')) || undefined;
      if (host !== savedStun?.host || port !== savedStun?.port)
        advanced.stun = { ...(host ? { host } : {}), ...(port ? { port } : {}) };
    }
    token.value = '';
    await save({
      relayUrl,
      ...(hostToken ? { hostToken } : {}),
      ...(enable ? { enabled: true } : {}),
      ...(hub.advanced && Object.keys(advanced).length ? { advanced } : preference),
    });
  }
  return (
    <SettingsFormDialog
      title={t('settings.devices.hubSetup')}
      className="multi-device-config multi-device-hub"
      description={t('settings.devices.hubHint')}
      busy={busy}
      onClose={onClose}
      submitLabel={t(first ? 'settings.devices.saveAndEnable' : 'settings.devices.saveHub')}
      leadingAction={
        first && (
          <Button
            variant="ghost"
            type="button"
            isDisabled={busy}
            onClick={(e) => {
              const form = e.currentTarget.closest('form');
              if (form?.reportValidity()) void submit(form, false);
            }}
          >
            {t('settings.devices.saveOnly')}
          </Button>
        )
      }
      onSubmit={(form) => submit(form, first)}
    >
      <div className="multi-device-fields">
        <label>
          {t('settings.devices.hubUrl')}
          <input
            name="relayUrl"
            type="text"
            inputMode="url"
            placeholder="hub.example.com"
            onInput={(e) => {
              setSameHub(hubOrigin(e.currentTarget.value) === hub.relayUrl);
              setCloudflareDraft(undefined);
            }}
            defaultValue={hub.relayUrl}
            required
            maxLength={2048}
            spellCheck={false}
            disabled={busy}
          />
        </label>
        <label>
          {t('settings.devices.token')}
          <input
            name="hostToken"
            type="password"
            autoComplete="new-password"
            maxLength={4096}
            placeholder={
              hub.tokenConfigured
                ? t('settings.devices.tokenSaved')
                : t('settings.devices.tokenPlaceholder')
            }
            disabled={busy}
          />
        </label>

        <small>{t('settings.devices.tokenHint')}</small>
        {typeof hub.forceRelay === 'boolean' && (
          <div className="multi-device-inline">
            <SettingsFormCopy
              label={t('settings.devices.forceRelay')}
              description={
                <span id={relayHintId}>
                  {t(
                    locked
                      ? 'settings.devices.forceRelayLocked'
                      : 'settings.devices.forceRelayHint',
                  )}
                </span>
              }
            />
            <UiSwitch
              aria-label={t('settings.devices.forceRelay')}
              aria-describedby={relayHintId}
              checked={forceRelay}
              disabled={busy || locked}
              onClick={() => setRelayDraft(!forceRelay)}
            />
          </div>
        )}
        {hub.advanced && !locked && (
          <details className="multi-device-advanced">
            <summary>{t('settings.devices.hubAdvanced')}</summary>
            <div className="multi-device-fields" key={String(sameHub)}>
              <small>
                {t(forceRelay ? 'settings.devices.stunDisabled' : 'settings.devices.stunHint')}
              </small>
              <div className="multi-device-inline">
                <label>
                  {t('settings.devices.stunHost')}
                  <input
                    name="stunHost"
                    placeholder={t('settings.devices.stunAutoHost')}
                    defaultValue={savedStun?.host}
                    maxLength={253}
                    spellCheck={false}
                    autoComplete="off"
                    disabled={busy || forceRelay}
                  />
                </label>
                <label>
                  {t('settings.devices.stunPort')}
                  <input
                    name="stunPort"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={65535}
                    step={1}
                    placeholder={t('settings.devices.stunAutoPort')}
                    defaultValue={savedStun?.port}
                    disabled={busy || forceRelay}
                  />
                </label>
              </div>
              {supportsCloudflare && (
                <div className="multi-device-inline">
                  <SettingsFormCopy
                    label={t('settings.devices.cloudflareStun')}
                    description={
                      <span id={cloudflareHintId}>{t('settings.devices.cloudflareStunHint')}</span>
                    }
                  />
                  <UiSwitch
                    aria-label={t('settings.devices.cloudflareStun')}
                    aria-describedby={cloudflareHintId}
                    checked={cloudflareStun}
                    disabled={busy || forceRelay}
                    onClick={() => setCloudflareDraft(!cloudflareStun)}
                  />
                </div>
              )}
            </div>
          </details>
        )}
      </div>
      {feedback}
    </SettingsFormDialog>
  );
}

function directOrigin(value: string) {
  try {
    const url = new URL(value);
    if (
      url.protocol === 'https:' &&
      url.origin === value.replace(/\/$/, '') &&
      !['0.0.0.0', '[::]'].includes(url.hostname)
    )
      return url.origin;
  } catch {
    return;
  }
}

export function DirectAddress({
  status,
  endpoints,
  endpoint,
  disabled,
  onChange,
}: {
  status: DirectAccessStatusView;
  endpoints: string[];
  endpoint: string;
  disabled: boolean;
  onChange(value: string): void;
}) {
  return (
    <div className="multi-device-target">
      {endpoints.length > 1 ? (
        <UiSelect
          label={t('settings.devices.pairAddress')}
          value={endpoint}
          options={endpoints.map((value) => ({
            value,
            label: value,
            detail: t(
              status.customEndpoints.includes(value)
                ? 'settings.devices.endpointCustom'
                : 'settings.devices.endpointAuto',
            ),
          }))}
          disabled={disabled}
          onChange={onChange}
        />
      ) : (
        <small>
          {t('settings.devices.pairAddress')} · {endpoint}
        </small>
      )}
    </div>
  );
}

export function DirectSettingsForm({
  status,
  busy,
  save,
  error,
  copy,
  feedback,
  onClose,
  endpoints,
  endpoint,
  onSelect,
  showRoot,
}: DirectFormProps & {
  copy(value: string, message: string): void;
  endpoints: string[];
  endpoint: string;
  onSelect(value: string): void;
  showRoot: boolean;
}) {
  const [source, setSource] = useState<string>(status.tlsSource ?? 'self_signed');
  const pin = status.tlsFingerprintSha256;
  return (
    <SettingsFormDialog
      title={t('settings.devices.directConfig')}
      className="multi-device-config multi-device-direct"
      description={t('settings.devices.directAccessDescription')}
      busy={busy}
      onClose={onClose}
      submitLabel={t('settings.devices.saveDirect')}
      onSubmit={async (form) => {
        const data = new FormData(form);
        const customEndpoints: string[] = [];
        for (const raw of String(data.get('endpoints')).split(/\n/)) {
          if (!raw.trim()) continue;
          const url = directOrigin(raw.trim());
          if (!url || url === status.hub?.relayUrl.replace(/^wss:/, 'https:')) {
            error(t('settings.devices.invalidEndpoint'));
            return;
          }
          if (!customEndpoints.includes(url)) customEndpoints.push(url);
        }
        const update: DirectAccessSettingsUpdate = {
          port: Number(data.get('port')),
          host: String(data.get('host')).trim(),
          customEndpoints,
        };
        if (source === 'imported') {
          const cert = data.get('certFile') as File;
          const key = data.get('keyFile') as File;
          if (cert.size || key.size || status.tlsSource !== 'imported') {
            if (!cert.size || !key.size || cert.size + key.size > 100 * 1024) {
              error(t('settings.devices.importError'));
              return;
            }
            try {
              const [certPem, keyPem] = await Promise.all([cert.text(), key.text()]);
              if (!form.isConnected) return;
              update.tls = { source, certPem, keyPem };
            } catch {
              error(t('settings.devices.importError'));
              return;
            }
          }
        } else if (
          source !== status.tlsSource &&
          (source === 'self_signed' || source === 'configured')
        ) {
          update.tls = { source };
        }

        await save(update);
      }}
    >
      <div className="multi-device-fields">
        <label>
          {t('settings.devices.publicUrl')}
          <textarea
            name="endpoints"
            defaultValue={status.customEndpoints.join('\n')}
            rows={2}
            disabled={busy}
            spellCheck={false}
            placeholder="https://runtime.example.com"
          />
        </label>
        <small>{t('settings.devices.directHint')}</small>
        <div className="multi-device-inline">
          <label>
            {t('settings.devices.bindHost')}
            <input name="host" required defaultValue={status.host} disabled={busy} />
          </label>
          <label>
            {t('settings.devices.port')}
            <input
              name="port"
              type="number"
              required
              min={0}
              max={65535}
              defaultValue={status.configuredPort ?? status.port}
              disabled={busy}
            />
          </label>
        </div>
        <UiSelect
          label={t('settings.devices.certificate')}
          value={source}
          disabled={busy}
          onChange={setSource}
          options={[
            { value: 'self_signed', label: t('settings.devices.selfSigned') },
            { value: 'imported', label: t('settings.devices.imported') },
            ...(status.hasConfiguredTls
              ? [{ value: 'configured', label: t('settings.devices.configured') }]
              : []),
          ]}
        />
        {source === 'imported' && (
          <>
            <label>
              {t('settings.devices.certFile')}
              <input name="certFile" type="file" disabled={busy} />
            </label>
            <label>
              {t('settings.devices.keyFile')}
              <input name="keyFile" type="file" disabled={busy} />
            </label>
            {status.tlsSource === 'imported' && (
              <small>{t('settings.devices.keepCertificate')}</small>
            )}
          </>
        )}
        <small>{t('settings.devices.proxyHint')}</small>
        {status.listening && (
          <>
            <small>
              {t('settings.devices.trustMode')} ·{' '}
              {t(
                status.trustMode === 'pin'
                  ? 'settings.devices.trustMode.pin'
                  : 'settings.devices.trustMode.ca',
              )}
              {status.certificateExpiresAt &&
                ' · ' +
                  t('settings.devices.expires', {
                    date: new Date(status.certificateExpiresAt).toLocaleDateString(
                      desktopLanguage(),
                    ),
                  })}
            </small>
            {pin && (
              <div className="multi-device-inline">
                <code className="multi-device-mono">
                  {t('settings.devices.fingerprint')} · {pin}
                </code>
                <Button
                  size="sm"
                  variant="secondary"
                  type="button"
                  onPress={() => copy(pin, t('settings.devices.fingerprintCopied'))}
                >
                  {t('settings.devices.copy')}
                </Button>
              </div>
            )}
          </>
        )}

        {showRoot && status.selfSignedRoot && endpoint && (
          <SelfSignedRoot
            root={status.selfSignedRoot}
            endpoint={endpoint}
            copy={copy}
            address={
              endpoints.length > 1 && (
                <DirectAddress
                  status={status}
                  endpoints={endpoints}
                  endpoint={endpoint}
                  onChange={onSelect}
                  disabled={busy}
                />
              )
            }
          />
        )}
      </div>
      {feedback}
    </SettingsFormDialog>
  );
}
