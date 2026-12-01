import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccountSessionView, RuntimeModel } from '@hh/contracts';
import { client } from './chat-client.js';
import { ConnectionsPanel, useChannelAuthorization, useConnectorCliStatus } from './connections.js';
import { usePluginUi } from './plugin-ui.js';
import { DecisionSettingsPanel } from './decision-settings.js';
import { desktopBridge } from './desktop-bridge.js';
import { notificationStatus, openNotificationPermissions } from './native-channels.js';
import { modelKey } from './model-catalog.js';
import { t } from './locale.js';
import { useLaunchContent } from './launch-content.js';
import './setup-after-harness.css';

function NotificationAccess() {
  const [state, setState] = useState('');
  const opened = useRef(false);
  const check = useCallback(async () => (await notificationStatus()).notificationDatabase, []);
  useEffect(() => {
    let active = true;
    async function refresh() {
      try {
        const result = await check();
        if (!active) return;
        setState(result);
        if (result === 'permissionOrDatabaseUnavailable' && !opened.current) {
          opened.current = true;
          await openNotificationPermissions();
        }
      } catch {
        if (active) setState('unavailable');
      }
    }
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, [check]);
  return (
    <section className="setup-suite">
      <h2>{t('setup.permissions')}</h2>
      <p role="status">
        {t(
          !state
            ? 'setup.checking'
            : state === 'readable'
              ? 'setup.readable'
              : state === 'unsupportedSchema'
                ? 'settings.connections.unsupported'
                : 'setup.diskHint',
        )}
      </p>
      {state && state !== 'readable' && state !== 'unsupportedSchema' && (
        <button
          className="pill"
          onClick={() => void openNotificationPermissions().catch(() => setState('unavailable'))}
        >
          {t('setup.openDisk')}
        </button>
      )}
    </section>
  );
}

function AccessStep({ session }: { session: AccountSessionView }) {
  const [cache] = useState({});
  const authorization = useChannelAuthorization();
  const connectorCli = useConnectorCliStatus(session.agent.agentId);
  const plugins = usePluginUi();
  return (
    <>
      {desktopBridge() && <NotificationAccess />}
      <section className="setup-suite">
        <h2>{t('settings.nav.connections')}</h2>
        <ConnectionsPanel
          onboarding
          cache={cache}
          authorization={authorization}
          connectorCli={connectorCli}
          session={session}
          plugins={plugins.items}
          navigate={(page) => {
            location.hash = '#' + page;
          }}
        />
      </section>
    </>
  );
}

function ModelsStep({ finish }: { finish(): void }) {
  const [catalog, setCatalog] = useState<{ profileId: string; models: RuntimeModel[] }>();
  const [choice, setChoice] = useState('');
  const [revision, retry] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [decisionDirty, setDecisionDirty] = useState(false);
  const [decisionBusy, setDecisionBusy] = useState(false);
  const decision = useRef<HTMLDivElement>(null);
  const entering = useRef(false);
  useEffect(() => {
    let active = true;
    async function load() {
      setError('');
      const [main, profiles] = await Promise.all([
        client.mainConversation(),
        client.profiles(undefined, true),
      ]);
      const ready = profiles.filter((p) => p.availability === 'ready');
      const profile = main.runtimeProfileId
        ? profiles.find((p) => p.profileId === main.runtimeProfileId)
        : (ready.find((p) => p.kind === 'codex') ?? ready[0]);
      if (!profile) throw Error();
      const models = (await client.models(profile.profileId)).filter((m) => m.available !== false);
      if (!active) return;
      const luna =
        profile.kind === 'codex' &&
        (models.find((m) => m.source === 'native' && /(?:^|[-/ ])luna(?:$|[-/ ])/i.test(m.id)) ??
          models.find((m) => /(?:^|[-/ ])luna(?:$|[-/ ])/i.test(m.id)));
      const fallback =
        models.find((m) => main.runtimeModel && modelKey(m) === modelKey(main.runtimeModel)) ??
        models.find((m) => m.isDefault) ??
        models[0];
      const selected = luna || fallback;
      setCatalog({ profileId: profile.profileId, models });
      setChoice(selected ? modelKey(selected) : '');
    }
    void load().catch(() => {
      if (active) setError(t('desktop.chat.modelListUnavailable'));
    });
    return () => {
      active = false;
    };
  }, [revision]);

  async function saveMain() {
    const model = catalog?.models.find((m) => modelKey(m) === choice);
    if (!catalog || !model) return;
    setBusy(true);
    setError('');
    try {
      const current = await client.main(catalog.profileId);
      const { id, provider, configurationId, accountProviderId } = model;
      const saved = await client.selectRuntime(current.conversationId, {
        profileId: catalog.profileId,
        model: {
          id,
          ...(provider && { provider }),
          ...(configurationId && { configurationId }),
          ...(accountProviderId && { accountProviderId }),
        },
      });
      if (saved.profileId !== catalog.profileId || !saved.model || modelKey(saved.model) !== choice)
        throw Error();
      finish();
    } catch {
      setError(t('setup.saveFailed'));
    } finally {
      setBusy(false);
    }
  }
  function enter() {
    if (!decisionDirty) {
      void saveMain();
      return;
    }
    const form = decision.current?.querySelector('form');
    if (!form || !form.reportValidity()) return;
    entering.current = true;
    form.requestSubmit();
  }
  return (
    <>
      <div className="setup-followup-scroll">
        <section className="setup-suite">
          <h2>{t('setup.mainModel')}</h2>
          {catalog?.models.length ? (
            <label>
              {t('setup.modelFor', { profile: catalog.profileId })}
              <select value={choice} disabled={busy} onChange={(e) => setChoice(e.target.value)}>
                {catalog.models.map((m) => (
                  <option key={modelKey(m)} value={modelKey(m)}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p role="status">
              {error || t(catalog ? 'desktop.chat.noModels' : 'desktop.chat.loading')}
            </p>
          )}
          {error && catalog?.models.length ? <p role="alert">{error}</p> : null}
          {(error || catalog?.models.length === 0) && (
            <button className="account-link" onClick={() => retry((n) => n + 1)}>
              {t('settings.onboarding.checkAgain')}
            </button>
          )}
        </section>
        <div ref={decision} className="setup-suite">
          <p>{t('setup.eventHint')}</p>
          <DecisionSettingsPanel
            onboarding
            onChange={() => setDecisionDirty(true)}
            onBusy={setDecisionBusy}
            onSaved={() => {
              setDecisionDirty(false);
              if (entering.current) {
                entering.current = false;
                void saveMain();
              }
            }}
            onSaveFailed={() => {
              entering.current = false;
            }}
          />
        </div>
      </div>
      <footer className="setup-final-actions">
        <button className="account-link" disabled={busy} onClick={finish}>
          {t('setup.skip')}
        </button>
        <button className="pill primary" disabled={!choice || busy || decisionBusy} onClick={enter}>
          {t('setup.saveEnter')}
        </button>
      </footer>
    </>
  );
}

export function SetupAfterHarness({
  session,
  stage,
  advance,
}: {
  session: AccountSessionView;
  stage: 'access' | 'models';
  advance(next: 'agent' | 'access' | 'models' | 'guide'): void;
}) {
  useLaunchContent(true);
  const access = stage === 'access';
  return (
    <main className="setup-followup">
      <header>
        <img src="./hi-harness-wordmark.png" alt="hi harness" />
      </header>
      <section className="setup-followup-content" key={stage}>
        <nav aria-label={t('setup.progress')}>
          <button onClick={() => advance('agent')}>{t('setup.harness')}</button>
          <span>›</span>
          <button aria-current={access ? 'step' : undefined} onClick={() => advance('access')}>
            {t('setup.access')}
          </button>
          <span>›</span>
          <span aria-current={!access ? 'step' : undefined}>{t('setup.models')}</span>
        </nav>
        <h1>{t(access ? 'setup.access' : 'setup.models')}</h1>
        {access ? (
          <div className="setup-followup-scroll">
            <AccessStep session={session} />
          </div>
        ) : (
          <ModelsStep finish={() => advance('guide')} />
        )}
        {access && (
          <footer>
            <button className="account-link" onClick={() => advance('models')}>
              {t('setup.skip')}
            </button>
            <button className="pill primary" onClick={() => advance('models')}>
              {t('settings.accountForm.next')}
            </button>
          </footer>
        )}
      </section>
    </main>
  );
}
