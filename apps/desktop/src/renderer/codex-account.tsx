import { useState, useRef } from 'react';
import { desktopIdentity } from './account-client.js';
import { t } from './locale.js';
import { IconButton } from './components.js';
import type { CodexCliStatus } from './harness-settings.js';
import './codex-account.css';

export function CodexLocalAccountChoice({
  disabled,
  onUseLocal,
  onBrowserSignIn,
  onCancel,
}: {
  disabled: boolean;
  onUseLocal(): void;
  onBrowserSignIn(): void;
  onCancel?(): void;
}) {
  return (
    <div className="cr-prompt">
      <strong>{t('settings.codexAccount.useLocalQuestion')}</strong>
      <p>{t('settings.codexAccount.useLocalNote')}</p>
      <div className="cr-actions">
        <button className="cr-button emph" disabled={disabled} onClick={onUseLocal}>
          {t('settings.codexAccount.useLocal')}
        </button>
        <button className="cr-button" disabled={disabled} onClick={onBrowserSignIn}>
          {t('settings.codexAccount.browserSignIn')}
        </button>
        {onCancel && (
          <button className="cr-link" onClick={onCancel}>
            {t('settings.codexAccount.cancel')}
          </button>
        )}
      </div>
    </div>
  );
}

export function CodexAccount({
  bridge,
  status,
  busy,
  refresh,
  checking,
  manualRestart = false,
}: {
  bridge: NonNullable<NonNullable<NonNullable<Window['webkit']>['messageHandlers']>['hh']>;
  status: CodexCliStatus;
  busy: boolean;
  refresh(): void;
  checking: boolean;
  manualRestart?: boolean;
}) {
  const [step, setStep] = useState<'idle' | 'choose' | 'logout' | 'browser' | 'saving'>('idle');
  const [key, setKey] = useState('');
  const [error, setError] = useState(false);
  const cancelled = useRef(false);
  const local = status.loginStatus === 'localChatgpt';
  const signedIn = local || status.loginStatus === 'chatgpt' || status.loginStatus === 'apiKey';
  const waiting = step === 'browser' || status.browserLoginPending;
  const idle = step === 'idle' && !waiting && !status.accountChangePending;
  const locked =
    busy ||
    (!manualRestart && !status.canApplyCodex) ||
    status.restartRequired ||
    status.cliAvailability !== 'available';

  async function change(mode: 'browser' | 'local' | 'logout') {
    setStep(mode === 'browser' ? 'browser' : 'saving');
    cancelled.current = false;
    setError(false);
    try {
      await bridge.postMessage({
        method: 'changeCodexAccount',
        identity: desktopIdentity(),
        mode,
        ...(mode === 'local' ? { key } : {}),
      });
    } catch {
      if (!cancelled.current) setError(true);
    } finally {
      setStep('idle');
      refresh();
    }
  }
  return (
    <section className="cr-section" aria-labelledby="codex-account-heading">
      <div className="cr-row">
        <div className="cr-copy">
          <h3 id="codex-account-heading">{t('settings.codexAccount.account')}</h3>
          <p role="status">
            {t(
              signedIn
                ? 'settings.codexAccount.signedIn'
                : status.loginStatus === 'unknown'
                  ? 'settings.codex.loginUnknown'
                  : 'settings.codexAccount.signedOut',
            )}
            {idle && (
              <>
                {' · '}
                {t(
                  local
                    ? 'settings.codexAccount.localInNote'
                    : signedIn
                      ? 'settings.codexAccount.browserInNote'
                      : status.loginStatus === 'unknown'
                        ? 'settings.codexAccount.unknownNote'
                        : 'settings.codexAccount.outNote',
                )}
              </>
            )}
          </p>
        </div>
        {idle && (
          <div className="cr-row-actions">
            <IconButton
              icon="refresh"
              label={t('settings.codexAccount.recheck')}
              disabled={checking || busy}
              onClick={refresh}
            />
            <button
              className="settings-row-action"
              disabled={locked}
              onClick={() => {
                setError(false);
                if (signedIn) setStep('logout');
                else if (status.localAccountKey) {
                  setKey(status.localAccountKey);
                  setStep('choose');
                } else void change('browser');
              }}
            >
              {t(signedIn ? 'settings.codexAccount.signOut' : 'settings.codexAccount.signIn')}
            </button>
          </div>
        )}
      </div>
      {status.accountChangePending || step === 'saving' ? (
        <p role="status">
          {t(
            manualRestart && status.accountChangePending
              ? 'settings.codexAccount.windowsRestart'
              : 'settings.codexAccount.applying',
          )}
        </p>
      ) : waiting ? (
        <div className="cr-prompt">
          <strong role="status">{t('settings.codexAccount.waitBrowser')}</strong>
          <p>{t('settings.codexAccount.waitNote')}</p>
          <button
            className="cr-link"
            onClick={async () => {
              cancelled.current = true;
              try {
                await bridge.postMessage({
                  method: 'cancelCodexLogin',
                  identity: desktopIdentity(),
                });
              } catch {
                setError(true);
              }
              refresh();
            }}
          >
            {t('settings.codexAccount.cancel')}
          </button>
        </div>
      ) : step === 'choose' ? (
        <CodexLocalAccountChoice
          disabled={locked}
          onUseLocal={() => void change('local')}
          onBrowserSignIn={() => void change('browser')}
          onCancel={() => setStep('idle')}
        />
      ) : step === 'logout' ? (
        <div className="cr-prompt">
          <strong>{t('settings.codexAccount.exitQuestion')}</strong>
          <p>{t('settings.codexAccount.exitNote')}</p>
          <div className="cr-actions">
            <button className="cr-button" disabled={locked} onClick={() => void change('logout')}>
              {t('settings.codexAccount.signOut')}
            </button>
            <button className="cr-link" onClick={() => setStep('idle')}>
              {t('settings.codexAccount.cancel')}
            </button>
          </div>
        </div>
      ) : null}
      {error && <p role="alert">{t('settings.codexAccount.failed')}</p>}
    </section>
  );
}
