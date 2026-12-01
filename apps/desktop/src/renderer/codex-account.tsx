import { useState, useRef } from 'react';
import { desktopIdentity } from './account-client.js';
import { t } from './locale.js';
import type { CodexCliStatus } from './harness-settings.js';
import './codex-account.css';

export function CodexAccount({
  bridge,
  status,
  busy,
  refresh,
  manualRestart = false,
}: {
  bridge: NonNullable<NonNullable<NonNullable<Window['webkit']>['messageHandlers']>['hh']>;
  status: CodexCliStatus;
  busy: boolean;
  refresh(): void;
  manualRestart?: boolean;
}) {
  const [step, setStep] = useState<'idle' | 'choose' | 'logout' | 'browser' | 'saving'>('idle');
  const [key, setKey] = useState('');
  const [error, setError] = useState(false);
  const cancelled = useRef(false);
  const local = status.loginStatus === 'localChatgpt';
  const signedIn = local || status.loginStatus === 'chatgpt' || status.loginStatus === 'apiKey';
  const waiting = step === 'browser' || status.browserLoginPending;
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
      <h3 id="codex-account-heading">{t('settings.codexAccount.account')}</h3>
      <div className="cr-row">
        <strong role="status">
          {t(
            signedIn
              ? 'settings.codexAccount.signedIn'
              : status.loginStatus === 'unknown'
                ? 'settings.codex.loginUnknown'
                : 'settings.codexAccount.signedOut',
          )}
        </strong>
        {step === 'idle' && !waiting && !status.accountChangePending && (
          <button
            className="cr-link"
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
      ) : step === 'choose' || step === 'logout' ? (
        <div className="cr-prompt">
          <strong>
            {t(
              step === 'choose'
                ? 'settings.codexAccount.useLocalQuestion'
                : 'settings.codexAccount.exitQuestion',
            )}
          </strong>
          <p>
            {t(
              step === 'choose'
                ? 'settings.codexAccount.useLocalNote'
                : 'settings.codexAccount.exitNote',
            )}
          </p>
          <div className="cr-actions">
            {step === 'choose' && (
              <button
                className="cr-button emph"
                disabled={locked}
                onClick={() => void change('local')}
              >
                {t('settings.codexAccount.useLocal')}
              </button>
            )}
            <button
              className="cr-button"
              disabled={locked}
              onClick={() => void change(step === 'choose' ? 'browser' : 'logout')}
            >
              {t(
                step === 'choose'
                  ? 'settings.codexAccount.browserSignIn'
                  : 'settings.codexAccount.signOut',
              )}
            </button>
            <button className="cr-link" onClick={() => setStep('idle')}>
              {t('settings.codexAccount.cancel')}
            </button>
          </div>
        </div>
      ) : (
        <>
          <p>
            {t(
              local
                ? 'settings.codexAccount.localInNote'
                : signedIn
                  ? 'settings.codexAccount.browserInNote'
                  : status.loginStatus === 'unknown'
                    ? 'settings.codexAccount.unknownNote'
                    : 'settings.codexAccount.outNote',
            )}
          </p>
          <button className="cr-link" onClick={refresh}>
            {t('settings.codexAccount.recheck')}
          </button>
        </>
      )}
      {error && <p role="alert">{t('settings.codexAccount.failed')}</p>}
    </section>
  );
}
