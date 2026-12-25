import { Button } from '@heroui/react/button';
import { useRef, useState } from 'react';
import type { AntigravityLoginResult, NativeCliSetupStatus } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { CliCode } from '../../ui/cli-code.js';

const messages = {
  signedIn: 'settings.harnessSettings.cliSignedIn',
  required: 'settings.harnessSettings.cliRequired',
  unverified: 'settings.harnessSettings.cliRetry',
  failed: 'settings.harnessSettings.cliFailed',
  manual: 'settings.harnessSettings.cliHost',
} as const;

export function AntigravityLogin({
  setup,
  disabled,
}: {
  setup: NativeCliSetupStatus;
  disabled: boolean;
}) {
  const [state, setState] = useState<AntigravityLoginResult['state']>();
  const [busy, setBusy] = useState<'check' | 'login'>();
  const pending = useRef(false);
  const [copied, setCopied] = useState<boolean>();
  const command = setup.commandHint || 'agy acp --login';
  const interactive = setup.localRuntime && setup.canLoginInteractively;
  const canLogin = interactive && (state === 'required' || state === 'failed');
  async function run(action: 'check' | 'login') {
    if (pending.current || disabled || !setup.canManage) return;
    pending.current = true;
    setBusy(action);
    setCopied(undefined);
    try {
      setState((await client.antigravityLogin(action)).state);
    } catch {
      setState('unverified');
    } finally {
      pending.current = false;
      setBusy(undefined);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <>
      <div className="cr-row">
        <p role="status" className="cr-copy">
          {t(
            busy === 'login'
              ? 'settings.harnessSettings.cliWaiting'
              : busy
                ? 'settings.harnessSettings.loading'
                : state
                  ? messages[state]
                  : 'settings.harnessSettings.geminiLoginUnverified',
          )}
        </p>
        {setup.canManage && (
          <>
            <Button
              size="sm"
              variant="secondary"
              type="button"
              isDisabled={disabled || !!busy}
              onPress={() => void run('check')}
            >
              {t('settings.harnessSettings.cliCheck')}
            </Button>
            {canLogin && (
              <Button
                size="sm"
                type="button"
                isDisabled={disabled || !!busy}
                onPress={() => void run('login')}
              >
                {t('settings.harnessSettings.cliLogin')}
              </Button>
            )}
          </>
        )}
      </div>
      {!busy &&
        (state === 'required' ||
          state === 'failed' ||
          state === 'manual' ||
          (!interactive && state === undefined)) && (
          <>
            {state === 'required' && <p>{t('settings.harnessSettings.cliHost')}</p>}
            <div className="cr-row">
              <div className="cr-copy">
                <CliCode>{command}</CliCode>
              </div>
              <Button size="sm" variant="secondary" type="button" onPress={() => void copy()}>
                {t(copied ? 'desktop.referencePreview.copied' : 'settings.harnessSettings.cliCopy')}
              </Button>
            </div>
            {copied === false && <p role="alert">{t('desktop.decisionRequest.copyFailed')}</p>}
          </>
        )}
    </>
  );
}
