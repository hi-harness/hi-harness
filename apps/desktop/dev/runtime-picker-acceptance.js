import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatView } from '../src/renderer/chat';
import { client } from '../src/renderer/chat-client';
import '../src/renderer/styles.css';
window.IS_REACT_ACT_ENVIRONMENT = true;
const base = {
  conversationId: 'fixture',
  profileId: 'codex',
  kind: 'codex',
  purpose: 'main',
  model: { id: 'fixture' },
  messages: [],
  events: [],
  runs: [],
  status: 'succeeded',
  canSend: true,
};
const ready = [
  { profileId: 'codex', kind: 'codex', availability: 'ready' },
  { profileId: 'pi', kind: 'pi', availability: 'ready' },
];
let root, catalog, mode, requests, pending, selections;
client.profiles = () => {
  requests++;
  return mode === 'defer'
    ? new Promise((resolve, reject) => pending.push({ resolve, reject }))
    : mode === 'fail'
      ? Promise.reject(Error('fixture'))
      : Promise.resolve(catalog);
};
client.models = async () => [];
client.watch = () => ({ close() {}, refresh() {} });
client.selectRuntime = async (_id, { profileId }) => {
  selections.push(profileId);
  return { ...base, profileId, kind: profileId };
};
window.pickerTest = {
  async mount(allUnavailable = false, initialMode = 'auto') {
    if (root) await act(async () => root.unmount());
    catalog = ready.map((p) => ({
      ...p,
      availability: allUnavailable || p.kind === 'pi' ? 'unavailable' : 'ready',
    }));
    mode = initialMode;
    requests = 0;
    pending = [];
    selections = [];
    root = createRoot(document.querySelector('#root'));
    await act(async () =>
      root.render(
        React.createElement(ChatView, {
          agentName: 'Fixture',
          harnessRevision: 0,
          modelSettingsRevision: 0,
          initialDraft: { text: '' },
          onDraftConsumed() {},
          onOpenSettings() {},
          initialChat: base,
          hidden: true,
          runtimeSettingsContainer: document.querySelector('#picker'),
        }),
      ),
    );
  },
  takePending() {
    const batch = pending.splice(0);
    return () => act(async () => batch.forEach((p) => p.resolve(ready)));
  },
  defer() {
    mode = 'defer';
  },
  fail() {
    mode = 'fail';
  },
  ready() {
    mode = 'auto';
    catalog = ready;
  },
  async resolve() {
    await act(async () => pending.splice(0).forEach((p) => p.resolve(ready)));
  },
  async reject() {
    await act(async () => pending.splice(0).forEach((p) => p.reject(Error('fixture'))));
  },
  async unmount() {
    await act(async () => root.unmount());
    root = null;
  },
  state() {
    return {
      requests,
      pending: pending.length,
      selections,
      text: document.querySelector('#picker').innerText,
    };
  },
};
