import { useState } from 'react';
import { Button } from '@heroui/react/button';
import type {
  DirectAccessSettingsUpdate,
  DirectAccessStatusView,
  HubAccessSettingsUpdate,
  HubAccessStatusView,
} from '@hi-harness/contracts';
import { t, desktopLanguage } from '../../i18n/locale.js';
import { UiSelect } from '../../ui/ui-select.js';

type Save<T> = (input: T) => Promise<boolean>;
interface DirectFormProps {
  status: DirectAccessStatusView;
  busy: boolean;
  save: Save<DirectAccessSettingsUpdate>;
  error(message: string): void;
}
function SaveButton({ busy, label }: { busy: boolean; label: string }) {
  return (
    <Button type="submit" className="pill" variant="secondary" size="sm" isDisabled={busy}>
      {label}
    </Button>
  );
}

export function ServiceNameForm({ status, busy, save }: DirectFormProps) {
  return (
    <form
      className="multi-device-fields"
      onSubmit={async (event) => {
        event.preventDefault();
        const input = event.currentTarget.elements.namedItem('serviceName') as HTMLInputElement;
        const serviceName = input.value.trim();
        if (await save({ serviceName })) input.value = serviceName;
      }}
    >
      <div className="multi-device-inline">
        <input
          name="serviceName"
          maxLength={64}
          aria-label={t('settings.devices.serviceName')}
          placeholder={status.computerName ?? status.hostName}
          defaultValue={status.serviceName}
          disabled={busy}
        />
        <SaveButton busy={busy} label={t('settings.devices.saveName')} />
      </div>
    </form>
  );
}

export function HubSettingsForm({
  hub,
  busy,
  save,
  error,
}: {
  hub: HubAccessStatusView;
  busy: boolean;
  save: Save<HubAccessSettingsUpdate>;
  error(message: string): void;
}) {
  return (
    <form
      className="multi-device-fields"
      autoComplete="off"
      onSubmit={async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const url = form.elements.namedItem('relayUrl') as HTMLInputElement;
        const token = form.elements.namedItem('hostToken') as HTMLInputElement;
        const p2p = form.elements.namedItem('p2pEnabled') as HTMLInputElement | null;
        const relayUrl = url.value.trim().replace(/\/$/, '');
        const hostToken = token.value.trim();
        if (!relayUrl || (!hostToken && (relayUrl !== hub.relayUrl || !hub.tokenConfigured))) {
          error(t('settings.devices.tokenRequired'));
          return;
        }
        token.value = '';
        await save({
          relayUrl,
          ...(hostToken ? { hostToken } : {}),
          ...(p2p ? { p2pEnabled: p2p.checked } : {}),
        });
      }}
    >
      <label>
        {' '}
        {t('settings.devices.hubUrl')}
        <input
          name="relayUrl"
          type="url"
          placeholder="https://hub.example.com"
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
      <label className="multi-device-inline">
        <input
          name="p2pEnabled"
          type="checkbox"
          defaultChecked={hub.p2pEnabled !== false}
          disabled={busy}
        />
        <span>{t('settings.devices.p2pEnabled')}</span>
      </label>
      <div className="multi-device-inline">
        <small>{t('settings.devices.tokenHint')}</small>
        <SaveButton busy={busy} label={t('settings.devices.saveHub')} />
      </div>
    </form>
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

export function DirectSettingsForm({
  status,
  busy,
  save,
  error,
  copy,
}: DirectFormProps & {
  copy(value: string, message: string): void;
}) {
  const [source, setSource] = useState<string>(status.tlsSource ?? 'self_signed');
  const pin = status.tlsFingerprintSha256;
  return (
    <details className="multi-device-direct">
      <summary>{t('settings.devices.advancedTitle')}</summary>
      <form
        className="multi-device-fields"
        onSubmit={async (event) => {
          event.preventDefault();
          const form = event.currentTarget;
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
          if (await save(update)) {
            for (const file of form.querySelectorAll<HTMLInputElement>('input[type=file]'))
              file.value = '';
          }
        }}
      >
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
                  onPress={() => copy(pin, t('settings.devices.fingerprintCopied'))}
                >
                  {t('settings.devices.copy')}
                </Button>
              </div>
            )}
          </>
        )}
        <SaveButton busy={busy} label={t('settings.devices.saveDirect')} />
      </form>
    </details>
  );
}
