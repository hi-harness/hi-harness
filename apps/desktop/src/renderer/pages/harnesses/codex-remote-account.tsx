import { isCodexSignedIn } from './codex-status.js';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react/button';
import type { CodexDeviceAuthState } from '@hi-harness/contracts';
import { gatewayRequest } from '../../host/chat-client.js';
import { desktopIdentity } from '../../host/account-client.js';
import { desktopBridge } from '../../host/desktop-bridge.js';
import { t } from '../../i18n/locale.js';
import { Icon } from '../../ui/components.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import type { CodexCliStatus } from './harness-settings.js';
import './codex-account.css';

function isSafeOpenAiVerificationUrl(raw: string | undefined): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === 'https:' &&
      parsed.host === 'auth.openai.com' &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function CodexRemoteAccount({
  status,
  busy,
  checking,
  refresh,
}: {
  status: CodexCliStatus;
  busy: boolean;
  checking: boolean;
  refresh(): void;
}) {
  const [authState, setAuthState] = useState<CodexDeviceAuthState | null>(null);
  const [working, setWorking] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    void gatewayRequest('/v1/harness-installations/codex/device-auth', 'GET')
      .then((res) => {
        if (!mounted.current) return;
        const next = res as CodexDeviceAuthState;
        if (next.status === 'pending') setAuthState(next);
      })
      .catch(() => {});
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (authState?.status !== 'pending') return;
    let active = true;
    let pending = false;
    const timer = window.setInterval(() => {
      if (pending) return;
      pending = true;
      void gatewayRequest('/v1/harness-installations/codex/device-auth', 'GET')
        .then((res) => {
          if (!active || !mounted.current) return;
          setError(null);
          const next = res as CodexDeviceAuthState;
          setAuthState(next);
          if (next.status === 'completed') {
            refresh();
          } else if (next.status === 'failed') {
            setError(t('settings.codexRemote.failed'));
          }
        })
        .catch(() => {
          if (active) setError(t('settings.gateways.pollFailed'));
        })
        .finally(() => {
          pending = false;
        });
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [authState?.status, refresh]);

  const signedIn = isCodexSignedIn(status.loginStatus);
  const pending = authState?.status === 'pending';

  async function startDeviceAuth() {
    setWorking(true);
    setError(null);
    setCopied(false);
    try {
      const next = (await gatewayRequest(
        '/v1/harness-installations/codex/device-auth',
        'POST',
        {},
      )) as CodexDeviceAuthState;
      if (!mounted.current) return;
      setAuthState(next);
      if (next.status === 'completed') refresh();
      else if (next.status === 'failed') setError(t('settings.codexRemote.failed'));
    } catch {
      if (mounted.current) setError(t('settings.codexRemote.failed'));
    } finally {
      if (mounted.current) setWorking(false);
    }
  }

  async function cancelDeviceAuth() {
    setWorking(true);
    try {
      const next = (await gatewayRequest(
        '/v1/harness-installations/codex/device-auth/cancel',
        'POST',
        {},
      )) as CodexDeviceAuthState;
      if (mounted.current) setAuthState(next);
    } catch {
      if (mounted.current) setError(t('settings.codexRemote.failed'));
    } finally {
      if (mounted.current) setWorking(false);
    }
  }

  async function logout() {
    setWorking(true);
    setError(null);
    try {
      const result = (await gatewayRequest(
        '/v1/harness-installations/codex/logout',
        'POST',
        {},
      )) as { loginStatus?: string };
      if (result.loginStatus !== 'signedOut') throw new Error('codex_logout_failed');
      if (mounted.current) {
        setAuthState({ status: 'idle', loginStatus: result.loginStatus });
        refresh();
      }
    } catch {
      if (mounted.current) setError(t('settings.codexRemote.failed'));
    } finally {
      if (mounted.current) setWorking(false);
    }
  }

  async function copyCode(code: string) {
    try {
      const bridge = desktopBridge();
      if (bridge) {
        await bridge.postMessage({ method: 'copyText', text: code, identity: desktopIdentity() });
      } else {
        await navigator.clipboard.writeText(code);
      }
      setCopied(true);
      window.setTimeout(() => {
        if (mounted.current) setCopied(false);
      }, 2000);
    } catch {
      // Clipboard unavailable.
    }
  }

  return (
    <section className="cr-section" aria-labelledby="codex-remote-account-heading">
      <div className="cr-row">
        <div className="cr-copy">
          <h3 id="codex-remote-account-heading">{t('settings.codexAccount.account')}</h3>
          <p role="status">
            {t(
              signedIn
                ? 'settings.codexAccount.signedIn'
                : status.loginStatus === 'unknown'
                  ? 'settings.codex.loginUnknown'
                  : 'settings.codexAccount.signedOut',
            )}
            {' · '}
            {t('settings.codexRemote.note')}
          </p>
        </div>
        <div className="cr-row-actions">
          <Button
            type="button"
            isIconOnly
            variant="ghost"
            size="sm"
            className="cr-recheck"
            aria-label={t('settings.codexAccount.recheck')}
            data-ui-tooltip={t('settings.codexAccount.recheck')}
            isDisabled={checking || busy || working}
            onPress={refresh}
          >
            <Icon name="refresh" />
          </Button>
        </div>
      </div>

      {pending ? (
        <div className="cr-prompt">
          <strong role="status">{t('settings.codexRemote.waitingTitle')}</strong>
          <p>{t('settings.codexRemote.waitingHint')}</p>
          {isSafeOpenAiVerificationUrl(authState?.verificationUrl) && (
            <p>
              <a href={authState.verificationUrl} target="_blank" rel="noreferrer">
                {authState.verificationUrl}
              </a>
            </p>
          )}
          {authState?.userCode && (
            <div className="cr-actions cr-login-actions">
              <code style={{ fontSize: '15px', fontWeight: 700, letterSpacing: '0.08em' }}>
                {authState.userCode}
              </code>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onPress={() => void copyCode(authState.userCode!)}
              >
                {t(copied ? 'settings.codexRemote.copied' : 'settings.codexRemote.copyCode')}
              </Button>
            </div>
          )}
          <div className="cr-actions cr-login-actions">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              isDisabled={working}
              onPress={() => void cancelDeviceAuth()}
            >
              {t('settings.codexAccount.cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="cr-actions cr-login-actions">
          <Button
            type="button"
            variant="outline"
            size="sm"
            isDisabled={busy || working || status.cliAvailability !== 'available'}
            onPress={() => void startDeviceAuth()}
          >
            {t(
              signedIn ? 'settings.codexRemote.switchAction' : 'settings.codexRemote.signInAction',
            )}
          </Button>
          {signedIn && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="cr-sign-out"
              isDisabled={busy || working}
              onPress={() => void logout()}
            >
              {t('settings.codexAccount.signOut')}
            </Button>
          )}
        </div>
      )}

      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </section>
  );
}
