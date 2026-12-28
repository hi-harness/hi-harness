import { ModelForm } from '../models/model-settings.js';
import { useEffect, useState } from 'react';
import type { CodexInstallationStatus, NativeCliSetupStatus } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { AntigravityLogin } from './antigravity-login.js';
import { CodexRemoteAccount } from './codex-remote-account.js';
import { Button } from '@heroui/react/button';

export function RemoteSetup({
  onReady,
}: {
  onReady(kind: 'codex' | 'antigravity', configurationId?: string): void;
}) {
  const [adding, setAdding] = useState(false);
  const [access, setAccess] = useState<'checking' | 'restricted' | 'failed' | 'admin'>('checking');
  const [revision, reload] = useState(0);
  const [codex, setCodex] = useState<CodexInstallationStatus | null>();
  const [agy, setAgy] = useState<NativeCliSetupStatus | null>();
  const [configured, setConfigured] = useState<boolean>();
  useEffect(() => {
    let active = true;
    void client.harnessInstallations().then(
      (info) => {
        if (!active) return;
        if (!info.canManage) {
          setAccess('restricted');
          return;
        }
        setAccess('admin');
        void client.codexInstallation(true).then(
          (value) => active && setCodex(value),
          () => active && setCodex(null),
        );
        void client.harnessSetupStatus('antigravity').then(
          (value) => active && setAgy(value),
          () => active && setAgy(null),
        );
        void client.modelConfigurations().then(
          (items) => active && setConfigured(items.some((m) => m.protocol === 'responses')),
          () => active && setConfigured(undefined),
        );
      },
      () => active && setAccess('failed'),
    );
    return () => {
      active = false;
    };
  }, [revision]);
  function refresh(kind: 'codex' | 'antigravity', configurationId?: string) {
    reload((n) => n + 1);
    onReady(kind, configurationId);
  }
  return (
    <section className="remote-setup cr-groups">
      <div className="cr-row">
        <strong>{t('settings.remote.connected')}</strong>
        <Button type="button" variant="ghost" size="sm" onPress={() => reload((n) => n + 1)}>
          {t('settings.gateways.refresh')}
        </Button>
      </div>
      {access !== 'admin' ? (
        <p>
          {t(
            access === 'checking'
              ? 'settings.gateways.loading'
              : access === 'restricted'
                ? 'settings.gateways.restricted'
                : 'settings.gateways.readFailed',
          )}
        </p>
      ) : (
        <>
          <p>
            {t(
              configured === undefined
                ? 'settings.gateways.unknown'
                : configured
                  ? 'settings.remote.configured'
                  : 'settings.remote.empty',
            )}
          </p>
          {codex?.browserAuthSupported ? (
            <CodexRemoteAccount
              status={codex}
              busy={false}
              checking={false}
              refresh={() => refresh('codex')}
            />
          ) : (
            <p>
              Codex ·{' '}
              {t(
                codex === undefined
                  ? 'settings.gateways.loading'
                  : codex
                    ? 'settings.gateways.notSupported'
                    : 'settings.gateways.readFailed',
              )}
            </p>
          )}
          <section className="cr-section">
            <h3>{t('settings.nav.models')}</h3>
            {adding ? (
              <ModelForm
                direct
                value={null}
                protocols={['responses']}
                onCancel={() => setAdding(false)}
                onSaved={async (id) => {
                  setAdding(false);
                  refresh('codex', id);
                }}
              />
            ) : (
              <Button type="button" size="sm" variant="secondary" onPress={() => setAdding(true)}>
                {t('settings.remote.key')}
              </Button>
            )}
          </section>
          <div className="cr-section">
            <h3>Antigravity</h3>
            {agy?.installed ? (
              <AntigravityLogin
                setup={agy}
                disabled={false}
                onSignedIn={() => refresh('antigravity')}
              />
            ) : (
              <p>
                {t(
                  agy === undefined
                    ? 'settings.gateways.loading'
                    : agy
                      ? 'settings.gateways.missing'
                      : 'settings.gateways.readFailed',
                )}
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
}
