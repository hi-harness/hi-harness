import { SetupProgress, WelcomeStory } from './setup-frame.js';
import { desktopBridge } from './desktop-bridge.js';
import { Toast, useResultToast } from './result-toast.js';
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
import { SettingsFormDialog } from './settings-form-dialog.js';
import { AccountAvatar, accountDisplayName, prepareAccountAvatar } from './account-avatar.js';
import { PetAvatar as Avatar } from './pet-avatar.js';

import {
  AccountForm,
  LocalNameForm,
  rememberLoginAccount,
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

function SignInPage() {
  const [transferGuest, setTransferGuest] = useState<string>();
  const [providers, setProviders] = useState<AccountLoginProvider[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void accountRequest('providers')
      .then((value) => {
        if (active) {
          setProviders(value.items);
          setTransferGuest(value.transferGuest);
        }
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
        transferGuest={transferGuest}
        submitEmail={
          providers.some((provider) => provider.exclusive)
            ? undefined
            : ({ action, input }) => changeIdentity(action, input)
        }
        submit={(displayName) => changeIdentity('local', { displayName })}
        onBusyChange={setBusy}
      />
    ) : (
      <AccountForm
        transferGuest={transferGuest}
        providers={providers}
        onExternalLogin={(providerId) => changeIdentity('externalLogin', { providerId })}
        onBusyChange={setBusy}
        onSubmit={({ action, input }) => changeIdentity(action, input)}
      >
        {error && (
          <p role="alert" className="runtime-error">
            {error}
          </p>
        )}
      </AccountForm>
    );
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
      {language}
      <div className="account-card">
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
          rememberLoginAccount(value.session?.account);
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
          <div className="storage-toast-region" role="status">
            <Toast>
              <span>{storageNotice}</span>
              <button type="button" onClick={() => setStorageNotice('')}>
                {t('desktop.chat.close')}
              </button>
            </Toast>
          </div>
        )}
      </>
    );
  if (status && !error) return <SignInPage />;
  return (
    <main className="account-welcome">
      <LanguageSettings login />
      <div className="account-card">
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
  onAccountChange,
  onAgentChange,
  onClose,
}: {
  session: AccountSessionView;
  onAccountChange(account: AccountView): void;
  onAgentChange(agent: AgentView): void;
  onClose(): void;
}) {
  const [agents, setAgents] = useState<AgentView[]>([]);
  const [name, setName] = useState('');
  const creationAttempt = useRef<{ name: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editingName, setEditingName] = useState<string>();
  const [draftName, setDraftName] = useState('');
  const [nameError, setNameError] = useState('');
  const nameTrigger = useRef<HTMLButtonElement | null>(null);
  const { toast, showToast } = useResultToast();
  const [profileError, setProfileError] = useState('');
  const [dialog, setDialog] = useState<'create-agent' | 'password' | null>(null);
  const [createError, setCreateError] = useState('');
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
  function finishName() {
    setEditingName(undefined);
    setNameError('');
    requestAnimationFrame(() => nameTrigger.current?.focus());
  }
  function nameField(agent?: AgentView) {
    const id = agent ? agent.agentId : 'account';
    const value = agent ? desktopAgentName(agent) : session.account.displayName;
    const label = agent ? value : accountDisplayName(value);
    const editing = editingName === id;
    const editLabel = t(
      agent ? 'settings.accounts.editAgentName' : 'settings.accounts.editNickname',
    );
    const saveLabel = t(agent ? 'settings.accounts.saveName' : 'settings.accounts.saveNickname');
    const next = draftName.trim();
    const canSave = !busy && Boolean(next) && next !== value;
    return (
      <>
        <button
          type="button"
          className="account-edit-name"
          title={editLabel}
          aria-label={label + ' · ' + editLabel}
          disabled={busy || (editingName !== undefined && !editing)}
          hidden={editing}
          onClick={(event) => {
            nameTrigger.current = event.currentTarget;
            setDraftName(value);
            setNameError('');
            setEditingName(id);
          }}
        >
          <span>{label}</span>
          <Icon name="edit" />
        </button>
        {editing && (
          <div className="account-name-editing">
            <form
              className="account-nickname-editor"
              onSubmit={async (event) => {
                event.preventDefault();
                if (!canSave) return;
                setBusy(true);
                setNameError('');
                try {
                  if (agent) {
                    const renamed = await client.renameAgent(agent.agentId, next);
                    setAgents((items) =>
                      items.map((item) => (item.agentId === renamed.agentId ? renamed : item)),
                    );
                    if (renamed.agentId === session.agent.agentId) onAgentChange(renamed);
                  } else {
                    const updated = await accountRequest('updateProfile', { displayName: next });
                    onAccountChange(updated.account);
                  }
                  showToast(
                    t(
                      agent
                        ? 'settings.accounts.agentNameSaved'
                        : 'settings.accounts.nicknameSaved',
                    ),
                  );
                  finishName();
                } catch {
                  setNameError(
                    t(
                      agent
                        ? 'settings.accounts.couldNotSaveTheName'
                        : 'settings.accounts.couldNotSaveTheNickname',
                    ),
                  );
                } finally {
                  setBusy(false);
                }
              }}
              onKeyDownCapture={(event) => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!busy) finishName();
                }
                if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault();
              }}
            >
              <input
                autoFocus
                aria-label={t(
                  agent ? 'settings.accounts.newPaName' : 'settings.accounts.displayNickname',
                )}
                name={agent ? 'agentName' : 'displayName'}
                autoComplete={agent ? 'off' : 'nickname'}
                required
                maxLength={agent ? 120 : 80}
                disabled={busy}
                value={draftName}
                onChange={(event) => {
                  setDraftName(event.target.value);
                  setNameError('');
                }}
              />
              <button
                className="icon-button"
                type="submit"
                aria-label={saveLabel}
                title={saveLabel}
                disabled={!canSave}
              >
                <Icon name="check" />
              </button>
              <button
                className="icon-button"
                type="button"
                aria-label={t('desktop.action.cancel')}
                title={t('desktop.action.cancel')}
                disabled={busy}
                onClick={finishName}
              >
                <Icon name="close" />
              </button>
            </form>
            {nameError && (
              <p className="runtime-error" role="alert">
                {nameError}
              </p>
            )}
          </div>
        )}
      </>
    );
  }
  async function uploadAvatar(file: File) {
    const identity = desktopIdentity();
    setBusy(true);
    setProfileError('');
    let avatarDataUrl: string;
    try {
      avatarDataUrl = await prepareAccountAvatar(file);
    } catch {
      setProfileError(t('settings.accounts.avatarInvalid'));
      setBusy(false);
      return;
    }
    try {
      if (identity !== desktopIdentity()) return;
      const updated = await accountRequest('updateProfile', { avatarDataUrl });
      if (identity !== desktopIdentity()) return;
      onAccountChange(updated.account);
      showToast(t('settings.accounts.avatarSaved'));
    } catch {
      setProfileError(t('settings.accounts.avatarSaveFailed'));
    } finally {
      setBusy(false);
    }
  }
  async function createAgent() {
    setBusy(true);
    setCreateError('');
    try {
      const agentName = name.trim();
      if (creationAttempt.current?.name !== agentName)
        creationAttempt.current = { name: agentName, key: crypto.randomUUID() };
      const agent = await client.createAgent(agentName, creationAttempt.current.key);
      setAgents((current) =>
        current.some((item) => item.agentId === agent.agentId) ? current : [...current, agent],
      );
      setName('');
      creationAttempt.current = null;
      setDialog(null);
      await select(agent.agentId);
    } catch (failure) {
      setCreateError(
        t(
          failure instanceof Error && failure.message === 'invalid_request'
            ? 'settings.accounts.invalidAgentName'
            : 'settings.accounts.createAgentFailed',
        ),
      );
      setBusy(false);
    }
  }
  async function changePassword() {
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
    try {
      await changeIdentity('changePassword', { currentPassword, newPassword });
    } catch (failure) {
      setPasswordError(errorText(failure) + ' ' + t('settings.accounts.ifTheUpdateIsUnconfirmed'));
      setBusy(false);
    }
  }
  const accountIdLabel = t(
    session.account.kind === 'registered'
      ? session.account.username.includes('@')
        ? 'settings.accounts.signInEmail'
        : 'settings.accounts.signInAccount'
      : session.account.kind === 'external'
        ? 'settings.accounts.signInId'
        : 'settings.accounts.localAccount',
  );
  return (
    <Drawer
      title={t('settings.accounts.accountAndPa')}
      className="account-settings-panel"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <section
        className="account-settings-section"
        aria-label={t('settings.accounts.accountSettings')}
      >
        <div className="account-avatar-editor">
          <div className="account-avatar-upload">
            <AccountAvatar account={session.account} />
            <span className="account-avatar-pencil" aria-hidden="true">
              <Icon name="edit" />
            </span>
            <input
              type="file"
              disabled={busy}
              accept="image/png,image/jpeg,image/webp,image/gif"
              aria-label={t('settings.accounts.uploadAvatar')}
              title={
                t('settings.accounts.uploadAvatar') + ' · ' + t('settings.accounts.avatarHint')
              }
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) void uploadAvatar(file);
              }}
            />
          </div>
          <div className="account-profile-text">
            {nameField()}
            <p className="account-login-id">
              <span className="visually-hidden">{accountIdLabel} </span>
              {session.account.username}
            </p>
          </div>
        </div>
        {toast}
        {profileError && (
          <p className="runtime-error" role="alert">
            {profileError}
          </p>
        )}
      </section>
      <section className="account-agent-section" aria-label={t('settings.accounts.personalAgents')}>
        <header>
          <h3>{t('settings.accounts.personalAgents')}</h3>
          <button
            className="pill account-add-agent"
            type="button"
            disabled={busy}
            onClick={() => {
              setCreateError('');
              setDialog('create-agent');
            }}
          >
            <Icon name="plus" />
            {t('settings.accounts.createPa')}
          </button>
        </header>
        <div className="pa-list">
          {agents.map((agent) => (
            <div
              className={'pa-option' + (agent.agentId === session.agent.agentId ? ' selected' : '')}
              key={agent.agentId}
            >
              {nameField(agent)}
              {agent.agentId === session.agent.agentId ? (
                <small>
                  <Icon name="check" />
                  {t('settings.accounts.currentPa')}
                </small>
              ) : (
                <button
                  className="account-switch-agent"
                  type="button"
                  disabled={busy}
                  aria-label={t('settings.accounts.switchToAgent', {
                    name: desktopAgentName(agent),
                  })}
                  onClick={() => void select(agent.agentId)}
                >
                  {t('settings.accounts.switch')}
                </button>
              )}
            </div>
          ))}
        </div>
      </section>
      <section className="account-actions" aria-label={t('settings.accounts.accountOptions')}>
        {session.account.kind === 'registered' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setPasswordError('');
              setDialog('password');
            }}
          >
            {t('settings.accounts.changePassword')}
            <Icon name="chevron" />
          </button>
        )}
        <button
          type="button"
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
          <Icon name="logout" />
        </button>
      </section>
      {error && (
        <p className="runtime-error" role="alert">
          {error}
        </p>
      )}
      {dialog === 'create-agent' && (
        <SettingsFormDialog
          title={t('settings.accounts.createPa')}
          onClose={() => {
            setName('');
            setCreateError('');
            setDialog(null);
          }}
          onSubmit={createAgent}
          submitLabel={t('settings.accounts.createPa')}
          submitDisabled={!name.trim()}
          busy={busy}
        >
          <label className="settings-form-field">
            {t('settings.accounts.newPaName')}
            <input
              name="agentName"
              placeholder={t('settings.accounts.forExampleWorkAssistantOr')}
              required
              maxLength={120}
              disabled={busy}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setCreateError('');
              }}
            />
          </label>
          {createError && (
            <p className="runtime-error" role="alert">
              {createError}
            </p>
          )}
        </SettingsFormDialog>
      )}
      {dialog === 'password' && (
        <SettingsFormDialog
          title={t('settings.accounts.changePassword')}
          onClose={() => {
            setDialog(null);
            setCurrentPassword('');
            setNewPassword('');
            setConfirmation('');
          }}
          onSubmit={changePassword}
          submitLabel={t('settings.accounts.updatePassword')}
          submitDisabled={!currentPassword || !newPassword || !confirmation}
          busy={busy}
        >
          <input
            type="text"
            name="username"
            autoComplete="username"
            value={session.account.username}
            readOnly
            hidden
          />
          <label className="settings-form-field">
            {t('settings.accounts.currentPassword')}
            <input
              name="currentPassword"
              type="password"
              autoComplete="current-password"
              required
              maxLength={256}
              disabled={busy}
              value={currentPassword}
              onChange={(event) => {
                setCurrentPassword(event.target.value);
                setPasswordError('');
              }}
            />
          </label>
          <label className="settings-form-field">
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
              onChange={(event) => {
                setNewPassword(event.target.value);
                setPasswordError('');
              }}
            />
          </label>
          <label className="settings-form-field">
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
              onChange={(event) => {
                setConfirmation(event.target.value);
                setPasswordError('');
              }}
            />
          </label>
          <p className="account-hint">{t('settings.accounts.useAtLeast10Characters')}</p>
          {passwordError && (
            <p className="runtime-error" role="alert">
              {passwordError}
            </p>
          )}
        </SettingsFormDialog>
      )}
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
                    trigger.current?.focus({ preventScroll: true });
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
