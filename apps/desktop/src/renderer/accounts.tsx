import { SetupProgress, WelcomeStory } from './setup-frame.js';
import { desktopBridge } from './desktop-bridge.js';
import { hasSetup, presentation } from './desktop-presentation.js';
import { OverlayPresence } from './overlay-presence.js';
import { desktopAgentName, t } from './locale.js';
import { FirstLogin } from './desktop-presentation.js';
import { onboardingKey, readOnboarding } from './onboarding-state.js';
import { LanguageSettings } from './language-settings.js';
import { LoadingLabel } from './loading.js';
import { useLaunchContent } from './launch-content.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AccountSessionView, AccountView, AgentView } from '@hh/contracts';
import {
  accountRequest,
  desktopIdentity,
  rememberIdentity,
  reloadIdentity,
  type DesktopAccountStatus,
} from './account-client.js';
import { client } from './chat-client.js';
import { Drawer, Icon } from './components.js';
import { AccountAvatar, accountDisplayName, prepareAccountAvatar } from './account-avatar.js';
import { PetAvatar as Avatar } from './pet-avatar.js';

import {
  AccountForm,
  LocalNameForm,
  accountErrorText as errorText,
  type AccountLoginProvider,
} from './account-form.js';

async function changeIdentity(
  action:
    | 'local'
    | 'login'
    | 'register'
    | 'logout'
    | 'selectAgent'
    | 'changePassword'
    | 'externalLogin',
  input?: unknown,
) {
  await accountRequest(action, input);
  if (action === 'local' || action === 'externalLogin' || action === 'register') {
    const { session } = await accountRequest('session');
    if (
      session &&
      (action === 'local' || action === 'register' || hasSetup(session.account.providerId))
    ) {
      const key = onboardingKey(session);
      if (!readOnboarding(localStorage, key))
        localStorage.setItem(key, hasSetup(session.account.providerId) ? 'connectors' : 'agent');
    }
  }
  client.close();
  reloadIdentity();
}

function SignInForm({
  welcome = false,
  ...props
}: {
  welcome?: boolean;
  onBusyChange?(busy: boolean): void;
}) {
  const [providers, setProviders] = useState<AccountLoginProvider[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void accountRequest('providers')
      .then((value) => {
        if (active) setProviders(value.items);
      })
      .catch((failure) => {
        if (active) {
          setError(errorText(failure));
          setProviders([]);
        }
      });
    return () => {
      active = false;
    };
  }, []);
  if (!providers) return <p role="status">{t('settings.accounts.preparingSignIn')}</p>;
  const form =
    desktopBridge() && !presentation ? (
      <LocalNameForm
        submit={(displayName) => changeIdentity('local', { displayName })}
        onBusyChange={setBusy}
      />
    ) : (
      <AccountForm
        providers={providers}
        onExternalLogin={(providerId) => changeIdentity('externalLogin', { providerId })}
        onBusyChange={(value) => {
          setBusy(value);
          props.onBusyChange?.(value);
        }}
        onSubmit={({ action, input }) => changeIdentity(action, input)}
      >
        {error && (
          <p role="alert" className="runtime-error">
            {error}
          </p>
        )}
      </AccountForm>
    );
  if (!welcome) return form;
  const language = <LanguageSettings login disabled={busy} />;
  if (desktopBridge() && !presentation)
    return (
      <main className="onboarding onboarding-agent-select">
        <WelcomeStory agentName={desktopAgentName()} />
        <section className="onboarding-panel">
          {language}
          <SetupProgress step={1} />
          {form}
        </section>
      </main>
    );
  if (providers.some((p) => hasSetup(p.id)))
    return (
      <FirstLogin tools={language} name={desktopAgentName()}>
        {form}
      </FirstLogin>
    );
  return (
    <main className="account-welcome">
      <div className="account-card">
        {language}
        <Avatar />
        {form}
      </div>
    </main>
  );
}

export function AccountGate({
  children,
}: {
  children: (session: AccountSessionView) => ReactNode;
}) {
  const [status, setStatus] = useState<DesktopAccountStatus>();
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState('');
  const [storageNotice, setStorageNotice] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    let pending = false;
    let lastCheck = 0;
    let refreshSession = false;
    let timer: number | undefined;
    setError('');
    async function check(initial = false, force = false) {
      if (!active || pending) return;
      if (
        !initial &&
        !force &&
        (!refreshSession || document.hidden || Date.now() - lastCheck < 30_000)
      )
        return;
      pending = true;
      lastCheck = Date.now();
      const identity = desktopIdentity();
      try {
        const value = await accountRequest('session');
        if (!active || desktopIdentity() !== identity) return;
        if (initial) {
          rememberIdentity(value);
          if (value.session && value.canUpgradeChatStorage) {
            try {
              await client.setStorageVersion('auto');
            } catch {
              if (!active || desktopIdentity() !== value.revision) return;
              // The migration may have committed even when its final frame was lost.
              const actual = await client.getStorageVersion().catch((failure: unknown) => {
                const code = failure instanceof Error ? failure.message : String(failure);
                if (code === 'identity_changed' || code === 'unauthenticated') throw failure;
                return undefined;
              });
              if (!active || desktopIdentity() !== value.revision) return;
              if (
                actual?.eventQueueIndexesReady !== true ||
                actual.storageResumePending !== false
              ) {
                setError(t('settings.storageSpace.eventUpgradeFailed'));
                return;
              }
              if (actual.version === 'old')
                setStorageNotice(t('settings.storageSpace.startupKeptOld'));
            }
            if (!active || desktopIdentity() !== value.revision) return;
          }
          setStatus(value);
          refreshSession = hasSetup(value.session?.account.providerId);
          if (refreshSession)
            timer = window.setInterval(() => void check(), presentation!.sessionRefreshMs);
        } else if (!value.session || value.revision !== identity) {
          client.close();
          reloadIdentity();
        } else if (value.session.account.avatarDataUrl) {
          setStatus((current) =>
            current?.session && !current.session.account.avatarDataUrl ? value : current,
          );
        }
      } catch (failure) {
        if (active && initial) setError(errorText(failure));
      } finally {
        pending = false;
      }
    }
    const verify = () => void check(false, true);
    const focus = () => void check();
    // A feature can reject its own authorization while the hi harness account is still signed in.
    window.addEventListener('hh-session-expired', verify);
    window.addEventListener('hh-verify-provider-session', verify);
    window.addEventListener('focus', focus);
    void check(true);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('hh-session-expired', verify);
      window.removeEventListener('hh-verify-provider-session', verify);
      window.removeEventListener('focus', focus);
    };
  }, [retry]);
  useLaunchContent(Boolean(error || (status && !status.session)));
  if (status?.session)
    return (
      <>
        {children(status.session)}
        {storageNotice && (
          <div className="toast" role="status">
            {storageNotice}{' '}
            <button type="button" onClick={() => setStorageNotice('')}>
              {t('desktop.chat.close')}
            </button>
          </div>
        )}
      </>
    );
  if (status && !error) return <SignInForm welcome onBusyChange={setSigningIn} />;
  return (
    <main className="account-welcome">
      <div className="account-card">
        <LanguageSettings login disabled={signingIn} />
        <Avatar />
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button className="pill" onClick={() => setRetry(retry + 1)}>
              {t('settings.accounts.reconnect')}
            </button>
          </>
        ) : (
          <p>
            <LoadingLabel>{t('settings.accounts.connectingToTheLocalService')}</LoadingLabel>
          </p>
        )}
      </div>
    </main>
  );
}

export function AccountPanel({
  session,
  initialSignIn = false,
  onAccountChange,
  onClose,
}: {
  session: AccountSessionView;
  initialSignIn?: boolean;
  onAccountChange(account: AccountView): void;
  onClose(): void;
}) {
  const [agents, setAgents] = useState<AgentView[]>([]);
  const [name, setName] = useState('');
  const [creationKey, setCreationKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [signIn, setSignIn] = useState(initialSignIn);
  const [displayName, setDisplayName] = useState(session.account.displayName);
  const [profileResult, setProfileResult] = useState('');
  const [avatarResult, setAvatarResult] = useState('');
  const [avatarError, setAvatarError] = useState('');
  const avatarInput = useRef<HTMLInputElement>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [passwordError, setPasswordError] = useState('');
  useEffect(() => {
    let stale = false;
    void client
      .agents()
      .then((value) => {
        if (!stale) setAgents(value.items);
      })
      .catch((failure) => {
        if (!stale) setError(errorText(failure));
      });
    return () => {
      stale = true;
    };
  }, []);
  async function select(agentId: string) {
    setBusy(true);
    setError('');
    try {
      await changeIdentity('selectAgent', { agentId });
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }
  return (
    <Drawer
      title={t('settings.accounts.accountAndPa')}
      className="account-settings-panel"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <p className="account-hint">
        {session.account.kind === 'local'
          ? t('settings.accounts.existingLocalAccount')
          : t('settings.accounts.signedInAccount')}
        {t('settings.accounts.eachPaHasItsOwn')}
      </p>
      <section
        className="account-settings-section"
        aria-label={t('settings.accounts.accountSettings')}
      >
        <div className="account-avatar-editor">
          <button
            type="button"
            disabled={busy}
            className="account-avatar-upload"
            aria-label={t('settings.accounts.uploadAvatar')}
            title={t('settings.accounts.uploadAvatar')}
            onClick={() => avatarInput.current?.click()}
          >
            <AccountAvatar account={session.account} />
            <span className="account-avatar-edit-icon">
              <Icon name="plus" />
            </span>
          </button>
          <div>
            <h3>{accountDisplayName(session.account.displayName)}</h3>
            <button
              type="button"
              className="account-link"
              disabled={busy}
              onClick={() => avatarInput.current?.click()}
            >
              {t('settings.accounts.uploadAvatar')}
            </button>
            <p className="account-hint">{t('settings.accounts.avatarHint')}</p>
          </div>
          <input
            ref={avatarInput}
            type="file"
            hidden
            accept="image/png,image/jpeg,image/webp,image/gif"
            onChange={async (event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (!file) return;
              const identity = desktopIdentity();
              setBusy(true);
              setAvatarResult('');
              setAvatarError('');
              let avatarDataUrl: string;
              try {
                avatarDataUrl = await prepareAccountAvatar(file);
              } catch {
                setAvatarError(t('settings.accounts.avatarInvalid'));
                setBusy(false);
                return;
              }
              if (identity !== desktopIdentity()) {
                setBusy(false);
                return;
              }
              try {
                const updated = await accountRequest('updateProfile', { avatarDataUrl });
                if (identity !== desktopIdentity()) return;
                onAccountChange(updated.account);
                setAvatarResult(t('settings.accounts.avatarSaved'));
              } catch {
                setAvatarError(t('settings.accounts.avatarSaveFailed'));
              } finally {
                setBusy(false);
              }
            }}
          />
        </div>
        {avatarResult && <p role="status">{avatarResult}</p>}
        {avatarError && (
          <p className="runtime-error" role="alert">
            {avatarError}
          </p>
        )}
        <details className="settings-fold account-identity">
          <summary>{t('settings.accounts.accountSettings')}</summary>
          <p className="account-hint">
            {session.account.kind === 'registered'
              ? session.account.username.includes('@')
                ? t('settings.accounts.signInEmail')
                : t('settings.accounts.signInAccount')
              : session.account.kind === 'external'
                ? t('settings.accounts.signInId')
                : t('settings.accounts.localAccount')}
            : {session.account.username}
          </p>
          <form
            className="account-form"
            onSubmit={(event) => {
              event.preventDefault();
              setBusy(true);
              setProfileResult('');
              void accountRequest('updateProfile', { displayName: displayName.trim() })
                .then((updated) => {
                  onAccountChange(updated.account);
                  setDisplayName(updated.account.displayName);
                  setProfileResult(t('settings.accounts.nicknameSaved'));
                })
                .catch(() => setProfileResult(t('settings.accounts.couldNotSaveTheNickname')))
                .finally(() => setBusy(false));
            }}
          >
            <label>
              {t('settings.accounts.displayNickname')}
              <input
                name="displayName"
                autoComplete="nickname"
                value={displayName}
                required
                maxLength={80}
                disabled={busy}
                onChange={(event) => {
                  setDisplayName(event.target.value);
                  setProfileResult('');
                }}
              />
            </label>
            <button
              className="pill"
              type="submit"
              disabled={
                busy || !displayName.trim() || displayName.trim() === session.account.displayName
              }
            >
              {t('settings.accounts.saveNickname')}
            </button>
            {profileResult && <p role="status">{profileResult}</p>}
          </form>
          {session.account.kind === 'registered' ? (
            <details className="account-password">
              <summary>{t('settings.accounts.changePassword')}</summary>
              <form
                className="account-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (newPassword !== confirmation) {
                    setPasswordError(t('settings.accounts.theNewPasswordsDoNot'));
                    return;
                  }
                  if (new TextEncoder().encode(newPassword).length > 256) {
                    setPasswordError(t('settings.accounts.theNewPasswordCanBe'));
                    return;
                  }
                  setBusy(true);
                  setPasswordError('');
                  void changeIdentity('changePassword', { currentPassword, newPassword }).catch(
                    (failure) => {
                      setPasswordError(
                        errorText(failure) + t('settings.accounts.ifTheUpdateIsUnconfirmed'),
                      );
                      setBusy(false);
                    },
                  );
                }}
              >
                <input
                  type="text"
                  name="username"
                  autoComplete="username"
                  value={session.account.username}
                  readOnly
                  hidden
                />
                <label>
                  {t('settings.accounts.currentPassword')}
                  <input
                    name="currentPassword"
                    type="password"
                    autoComplete="current-password"
                    required
                    maxLength={256}
                    disabled={busy}
                    value={currentPassword}
                    onChange={(event) => setCurrentPassword(event.target.value)}
                  />
                </label>
                <label>
                  {t('settings.accounts.newPassword')}
                  <input
                    name="newPassword"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={10}
                    maxLength={256}
                    disabled={busy}
                    value={newPassword}
                    onChange={(event) => setNewPassword(event.target.value)}
                  />
                </label>
                <label>
                  {t('settings.accounts.confirmNewPassword')}
                  <input
                    name="confirmNewPassword"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={10}
                    maxLength={256}
                    disabled={busy}
                    value={confirmation}
                    onChange={(event) => setConfirmation(event.target.value)}
                  />
                </label>
                <p className="account-hint">{t('settings.accounts.useAtLeast10Characters')}</p>
                <button
                  className="pill"
                  type="submit"
                  disabled={busy || !currentPassword || !newPassword || !confirmation}
                >
                  {busy ? (
                    <LoadingLabel>{t('settings.accounts.saving')}</LoadingLabel>
                  ) : (
                    t('settings.accounts.updatePassword')
                  )}
                </button>
                {passwordError && (
                  <p role="alert" className="runtime-error">
                    {passwordError}
                  </p>
                )}
              </form>
            </details>
          ) : (
            <p className="account-hint">
              {session.account.kind === 'external'
                ? t('settings.accounts.thisAccountUsesAnExternal')
                : t('settings.accounts.thisLocalAccountSignsIn')}
            </p>
          )}
        </details>
      </section>
      <h3>{t('settings.accounts.personalAgents')}</h3>
      <div className="pa-list">
        {agents.map((agent) => (
          <button
            className={'pa-option' + (agent.agentId === session.agent.agentId ? ' selected' : '')}
            disabled={busy || agent.agentId === session.agent.agentId}
            key={agent.agentId}
            onClick={() => void select(agent.agentId)}
          >
            <strong>{desktopAgentName(agent)}</strong>
            <small>
              {agent.agentId === session.agent.agentId
                ? t('settings.accounts.currentPa')
                : t('settings.accounts.switch')}
            </small>
          </button>
        ))}
      </div>
      <details className="settings-fold">
        <summary>{t('settings.accounts.createPa')}</summary>
        <form
          className="account-form"
          onSubmit={(event) => {
            event.preventDefault();
            setBusy(true);
            setError('');
            void client
              .createAgent(name.trim(), creationKey)
              .then(async (agent) => {
                setAgents((current) =>
                  current.some((item) => item.agentId === agent.agentId)
                    ? current
                    : [...current, agent],
                );
                setName('');
                setCreationKey(crypto.randomUUID());
                await select(agent.agentId);
              })
              .catch((failure) => {
                setError(errorText(failure));
                setBusy(false);
              });
          }}
        >
          <label>
            {t('settings.accounts.newPaName')}
            <input
              name="agentName"
              placeholder={t('settings.accounts.forExampleWorkAssistantOr')}
              required
              maxLength={120}
              disabled={busy}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <button className="pill primary" disabled={busy || !name.trim()} type="submit">
            {busy ? (
              <LoadingLabel>{t('settings.accounts.working')}</LoadingLabel>
            ) : (
              t('settings.accounts.createPa')
            )}
          </button>
        </form>
      </details>
      {error && (
        <p className="runtime-error" role="alert">
          {error}
        </p>
      )}
      <div className="account-actions">
        <button className="pill" disabled={busy} onClick={() => setSignIn(!signIn)}>
          {signIn
            ? t('settings.accounts.hideSignIn')
            : t('settings.accounts.signInToAnotherAccount')}
        </button>
        <button
          className="pill"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void changeIdentity('logout').catch((failure) => {
              setError(errorText(failure));
              setBusy(false);
            });
          }}
        >
          {t('settings.accounts.signOut')}
        </button>
      </div>
      {signIn && <SignInForm onBusyChange={setBusy} />}
    </Drawer>
  );
}

export function AccountMenu({
  account,
  onConfigure,
}: {
  account: AccountView;
  onConfigure(): void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLDivElement>(null);
  const label = accountDisplayName(account.displayName);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return (
    <div
      className="account-menu"
      ref={container}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        type="button"
        className="account-switch"
        ref={trigger}
        aria-label={t('settings.accounts.accountMenu') + ': ' + label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="account-dropdown"
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
          event.preventDefault();
          setOpen(true);
          requestAnimationFrame(() => options.current?.querySelector('button')?.focus());
        }}
      >
        <AccountAvatar account={account} />
      </button>
      <OverlayPresence>
        {open && (
          <div className="account-dropdown" data-overlay-surface>
            <div className="account-dropdown-card">
              <div className="account-dropdown-profile">
                <strong>{label}</strong>
              </div>
              <div
                className="account-dropdown-options"
                id="account-dropdown"
                role="menu"
                aria-label={t('settings.accounts.accountOptions')}
                ref={options}
                onKeyDown={(event) => {
                  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
                  event.preventDefault();
                  const buttons = [
                    ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
                      'button:not(:disabled)',
                    ),
                  ];
                  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
                  const next =
                    event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? buttons.length - 1
                        : (index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) %
                          buttons.length;
                  buttons[next]?.focus();
                }}
              >
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    setOpen(false);
                    onConfigure();
                  }}
                >
                  <Icon name="sliders" />
                  {t('settings.title')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    setError('');
                    void changeIdentity('logout').catch((failure) => {
                      setError(errorText(failure));
                      setBusy(false);
                    });
                  }}
                >
                  <Icon name="logout" />
                  {busy ? (
                    <LoadingLabel>{t('settings.accounts.signingOut')}</LoadingLabel>
                  ) : (
                    t('settings.accounts.signOut')
                  )}
                </button>
              </div>
              {error && (
                <p className="runtime-error" role="alert">
                  {error}
                </p>
              )}
            </div>
          </div>
        )}
      </OverlayPresence>
    </div>
  );
}
