import { FeedbackToast } from '../../ui/result-toast.js';
import { useState, useRef, useEffect } from 'react';
import { desktopIdentity } from '../../host/account-client.js';
import { t } from '../../i18n/locale.js';
import { IconButton } from '../../ui/components.js';
import type { CodexCliStatus } from './harness-settings.js';
import './codex-account.css';

export function CodexAccountButtons({
  local,
  signedIn,
  localKey,
  disabled,
  onLocal,
  onBrowser,
}: {
  local: boolean;
  signedIn: boolean;
  localKey: string | undefined;
  disabled: boolean;
  onLocal(key: string): void;
  onBrowser(): void;
}) {
  return (
    <div className="cr-actions">
      <button
        className="cr-button"
        disabled={disabled || local || !localKey}
        onClick={() => localKey && onLocal(localKey)}
      >
        {t(local ? 'settings.onboarding.usingLocalAccount' : 'settings.codexAccount.useLocal')}
      </button>
      <button className="cr-button" disabled={disabled || (signedIn && !local)} onClick={onBrowser}>
        {t(
          signedIn && !local
            ? 'settings.onboarding.otherAccountSignedIn'
            : 'settings.onboarding.signInOtherAccount',
        )}
      </button>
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
  const [step, setStep] = useState<'idle' | 'logout' | 'browser' | 'saving'>('idle');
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

  const attemptedLocal = useRef<string | undefined>(undefined);
  useEffect(() => {
    const key = status.localAccountKey;
    if (
      !key ||
      !status.preferLocalAccount ||
      signedIn ||
      locked ||
      waiting ||
      step !== 'idle' ||
      attemptedLocal.current === key ||
      status.accountChangePending
    )
      return;
    attemptedLocal.current = key;
    void change('local');
  }, [status, locked, signedIn, waiting, step]);

  async function change(mode: 'browser' | 'local' | 'logout') {
    setStep(mode === 'browser' ? 'browser' : 'saving');
    cancelled.current = false;
    setError(false);
    try {
      await bridge.postMessage({
        method: 'changeCodexAccount',
        identity: desktopIdentity(),
        mode,
        ...(!manualRestart ? { waitForActivation: true } : {}),
        ...(mode === 'local' ? { key: status.localAccountKey } : {}),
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
            {signedIn && (
              <button
                type="button"
                className="settings-row-action"
                disabled={locked}
                onClick={() => {
                  setError(false);
                  setStep('logout');
                }}
              >
                {t('settings.codexAccount.signOut')}
              </button>
            )}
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
      ) : (
        <CodexAccountButtons
          local={local}
          signedIn={signedIn}
          localKey={status.localAccountKey}
          disabled={locked}
          onLocal={() => void change('local')}
          onBrowser={() => void change('browser')}
        />
      )}
      {error && <FeedbackToast tone="danger">{t('settings.codexAccount.failed')}</FeedbackToast>}
    </section>
  );
}
