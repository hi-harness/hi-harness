import { transitionSetup as transitionSetupContent } from './setup-transition.js';

const transitionSetup = (update: () => void) => transitionSetupContent(update, false, true);
import type { AccountLoginProviderView, AccountView } from '@hh/contracts';
import { desktopAgentName, desktopLanguage, t } from './locale.js';
import { LoadingLabel } from './loading.js';
import { useState, type ReactNode } from 'react';

export interface AccountSubmission {
  action: 'login' | 'register';
  input: {
    username: string;
    password: string;
    displayName?: string;
    agentName?: string;
    transferGuest?: string;
  };
}
export type AccountLoginProvider = AccountLoginProviderView;

const lastUsernameKey = 'hh.desktop.lastUsername';

export function rememberLoginAccount(account: AccountView | undefined) {
  if (account?.kind === 'registered') localStorage.setItem(lastUsernameKey, account.username);
}

function loginProviderLabel(provider: AccountLoginProvider) {
  const locale = desktopLanguage();
  return (locale !== provider.defaultLocale && provider.labels?.[locale]?.trim()) || provider.label;
}
export const accountErrorText = (error: unknown) => {
  const code = error instanceof Error ? error.message : String(error);
  return (
    (
      {
        local_data_conflict: t('settings.accountForm.transferConflict'),
        unauthenticated: t('settings.accountForm.emailOrPasswordIsIncorrect'),
        invalid_request: t('settings.accountForm.enterAValidEmailA'),
        conflict: t('settings.accountForm.thisAccountAlreadyExistsSign'),
        forbidden: t('settings.accountForm.theCurrentPasswordIsIncorrect'),
        rate_limited: t('settings.accountForm.tooManyAttemptsTryAgain'),
        identity_changed: t('settings.accountForm.theAccountChangedInAnother'),
        keychain_unavailable: t('settings.accountForm.couldNotSaveSignIn'),
        login_expired: t('settings.accountForm.signInTimedOutSign'),
        browser_unavailable: t('settings.accountForm.couldNotOpenSignIn'),
      } as Record<string, string>
    )[code] ?? t('settings.accountForm.couldNotCompleteTheAction')
  );
};

/** Shared by installed onboarding and the signed-out desktop. */
export function AccountForm({
  transferGuest,
  initialMode = 'login',
  onSubmit,
  onBusyChange,
  nextStep = false,
  children,
  providers = [],
  onExternalLogin,
}: {
  transferGuest?: string | undefined;
  initialMode?: AccountSubmission['action'];
  onSubmit(value: AccountSubmission): Promise<void>;
  onBusyChange?(busy: boolean): void;
  nextStep?: boolean;
  children?: ReactNode;
  providers?: readonly AccountLoginProvider[];
  onExternalLogin?(providerId: string): Promise<void>;
}) {
  const [transfer, setTransfer] = useState(false);
  const [emailMode, setEmailMode] = useState(false);
  const [mode, setMode] = useState(initialMode);
  const [registrationEmail, setRegistrationEmail] = useState(
    () => `hi-${crypto.randomUUID().slice(-12)}@example.com`,
  );
  const [loginUsername, setLoginUsername] = useState(
    () => localStorage.getItem(lastUsernameKey) ?? '',
  );
  const [nickname, setNickname] = useState<string>();
  const displayName = nickname ?? t('settings.accountForm.defaultNickname');
  const [agentName, setAgentName] = useState('');
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const register = mode === 'register';
  const username = register ? registrationEmail : loginUsername;
  const hasProviders = providers.length > 0 && Boolean(onExternalLogin);
  const canSwitchToEmail = hasProviders && !providers.some((p) => p.exclusive);
  const showEmail = !hasProviders || (canSwitchToEmail && emailMode);
  return (
    <form
      className="account-form login-form"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        onBusyChange?.(true);
        setError('');
        const customAgentName = agentName.trim();
        try {
          await onSubmit({
            action: mode,
            input: {
              username: username.trim(),
              password,
              ...(transfer && transferGuest ? { transferGuest } : {}),
              ...(register ? { displayName: displayName.trim() } : {}),
              ...(register && customAgentName ? { agentName: customAgentName } : {}),
            },
          });
          setPassword('');
        } catch (failure) {
          setError(accountErrorText(failure));
        } finally {
          setBusy(false);
          onBusyChange?.(false);
        }
      }}
    >
      {!showEmail && (
        <div className="auth-title provider-title">
          <h2>{t('settings.accountForm.signInToHh')}</h2>
        </div>
      )}
      {!showEmail &&
        onExternalLogin &&
        providers.map((provider) => (
          <button
            key={provider.id}
            type="button"
            className="pill primary auth-submit provider-submit"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              onBusyChange?.(true);
              setError('');
              try {
                await onExternalLogin(provider.id);
              } catch (failure) {
                setError(accountErrorText(failure));
              } finally {
                setBusy(false);
                onBusyChange?.(false);
              }
            }}
          >
            {busy
              ? t('settings.accountForm.waitingForBrowserSignIn')
              : loginProviderLabel(provider)}
            <span aria-hidden="true">↗</span>
          </button>
        ))}
      {canSwitchToEmail && (
        <button
          type="button"
          className="auth-method-switch"
          disabled={busy}
          onClick={() =>
            transitionSetup(() => {
              setEmailMode(!showEmail);
              setVisible(false);
              setError('');
              setPassword('');
            })
          }
        >
          {showEmail
            ? t('settings.accountForm.otherSignInOptions')
            : t('settings.accountForm.signInOrRegisterWith')}
        </button>
      )}
      {showEmail && (
        <>
          <div className="auth-tabs" aria-label={t('settings.accountForm.accountActions')}>
            {(['register', 'login'] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={mode === value}
                className={mode === value ? 'selected' : ''}
                disabled={busy}
                onClick={() => {
                  if (value === mode) return;
                  transitionSetup(() => {
                    setMode(value);
                    setTransfer(false);
                    setVisible(false);
                    setError('');
                    setPassword('');
                  });
                }}
              >
                {value === 'register'
                  ? t('settings.accountForm.createAccount')
                  : t('settings.accountForm.signIn')}
              </button>
            ))}
          </div>
          <div className="auth-title">
            <h2>
              {register
                ? t('settings.accountForm.meetYourNewCompanion')
                : t('settings.accountForm.welcomeBack')}
            </h2>
            <p>
              {register
                ? t('settings.accountForm.oneAccountForAgentsWith')
                : t('settings.accountForm.signInToContinueWorking')}
            </p>
          </div>
          <label>
            {t(register ? 'settings.accountForm.email' : 'settings.accountForm.emailOrUsername')}
            <input
              name="username"
              type={register ? 'email' : 'text'}
              inputMode={register ? 'email' : 'text'}
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={username}
              required
              maxLength={254}
              disabled={busy}
              placeholder={register ? 'you@example.com' : undefined}
              onChange={(event) => {
                setTransfer(false);
                if (register) setRegistrationEmail(event.target.value);
                else setLoginUsername(event.target.value);
              }}
            />
          </label>
          {register && (
            <label>
              {t('settings.accountForm.yourNickname')}
              <input
                name="displayName"
                autoComplete="nickname"
                value={displayName}
                required
                maxLength={80}
                placeholder={t('settings.accountForm.whatShouldWeCallYou')}
                disabled={busy}
                onChange={(event) => setNickname(event.target.value)}
              />
            </label>
          )}
          <label>
            {t('settings.accountForm.password')}
            <div className="password-field">
              <input
                name="password"
                type={visible ? 'text' : 'password'}
                autoComplete={register ? 'new-password' : 'current-password'}
                value={password}
                required
                minLength={10}
                maxLength={256}
                placeholder={
                  register
                    ? t('settings.accountForm.atLeast10Characters')
                    : t('settings.accountForm.enterYourPassword')
                }
                disabled={busy}
                onChange={(event) => setPassword(event.target.value)}
              />
              <button
                type="button"
                className="password-reveal"
                onClick={() => setVisible(!visible)}
                aria-label={
                  visible
                    ? t('settings.accountForm.hidePassword')
                    : t('settings.accountForm.showPassword')
                }
              >
                {visible ? t('settings.accountForm.hide') : t('settings.accountForm.show')}
              </button>
            </div>
          </label>
          {register && (
            <label>
              {t('settings.accountForm.agentName')}
              <input
                name="agentName"
                value={agentName}
                maxLength={120}
                placeholder={desktopAgentName()}
                disabled={busy}
                onChange={(event) => setAgentName(event.target.value)}
              />
            </label>
          )}
          {transferGuest && (
            <label className="transfer-guest">
              <input
                type="checkbox"
                checked={transfer}
                disabled={busy}
                onChange={(event) => setTransfer(event.target.checked)}
              />
              <span>
                {t('settings.accountForm.transferGuest')}
                <small>{t('settings.accountForm.transferHelp')}</small>
              </span>
            </label>
          )}
          <button className="pill primary auth-submit" type="submit" disabled={busy}>
            {busy ? (
              <LoadingLabel>{t('settings.accountForm.working')}</LoadingLabel>
            ) : nextStep ? (
              t('settings.accountForm.next')
            ) : register ? (
              t('settings.accountForm.createAccountAndOpenHh')
            ) : (
              t('settings.accountForm.signInToHh')
            )}
            <span aria-hidden="true">↗</span>
          </button>
        </>
      )}
      {children}
      {error && (
        <p className="runtime-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

export function LocalNameForm({
  initialName,
  transferGuest,
  submit,
  submitEmail,
  onBusyChange,
}: {
  initialName?: string;
  transferGuest?: string | undefined;
  submit: (name: string) => Promise<void>;
  submitEmail: ((value: AccountSubmission) => Promise<void>) | undefined;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [emailMode, setEmailMode] = useState(false);
  const [nickname, setName] = useState<string>();
  const name = nickname ?? initialName ?? t('settings.accountForm.defaultNickname');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (emailMode && submitEmail)
    return (
      <AccountForm
        transferGuest={transferGuest}
        onSubmit={submitEmail}
        onBusyChange={(value) => {
          setBusy(value);
          onBusyChange?.(value);
        }}
      >
        <button
          type="button"
          className="auth-method-switch"
          disabled={busy}
          onClick={() => transitionSetup(() => setEmailMode(false))}
        >
          {t('settings.accountForm.continueLocally')}
        </button>
      </AccountForm>
    );
  return (
    <form
      className="account-form login-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!name.trim() || busy) return;
        setBusy(true);
        onBusyChange?.(true);
        setError('');
        try {
          await submit(name.trim());
        } catch (e) {
          setError(accountErrorText(e));
        } finally {
          setBusy(false);
          onBusyChange?.(false);
        }
      }}
    >
      <div className="auth-title">
        <h2>{t('setup.askName')}</h2>
      </div>
      <label>
        {t('settings.accountForm.yourNickname')}
        <input
          name="displayName"
          autoComplete="nickname"
          required
          maxLength={80}
          value={name}
          disabled={busy}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <button
        className="pill primary auth-submit"
        aria-busy={busy}
        aria-disabled={busy || !name.trim()}
        disabled={!name.trim()}
      >
        {t('settings.accountForm.next')}
      </button>
      {submitEmail && (
        <button
          type="button"
          className="auth-method-switch"
          disabled={busy}
          onClick={() => transitionSetup(() => setEmailMode(true))}
        >
          {t('settings.accountForm.signInOrRegisterWith')}
        </button>
      )}
    </form>
  );
}
