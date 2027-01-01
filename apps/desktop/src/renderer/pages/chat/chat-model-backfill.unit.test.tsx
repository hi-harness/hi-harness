import { createRoot, document } from '../models/model-test-dom.js';
import { act, StrictMode } from 'react';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatSnapshot } from '@hi-harness/contracts';
import { useChatModelBackfill } from './chat-model-backfill.js';
import { canUseModelSelection } from '../models/model-catalog.js';

type Props = Parameters<typeof useChatModelBackfill>[0];
const chat: ChatSnapshot = {
  conversationId: 'thread',
  profileId: 'pi',
  purpose: 'goal',
  kind: 'pi',
  nativeSessionId: '',
  messages: [],
  status: 'idle',
  events: [],
  canSend: true,
};
const catalog = {
  profileId: 'pi',
  loading: false,
  live: true,
  generation: 1,
  items: [{ id: 'native', name: 'Native', source: 'native' as const }],
};
function Probe(props: Props) {
  useChatModelBackfill(props);
  return null;
}
function fixture(t: test.TestContext, select: Props['selectRuntime'] = async () => chat) {
  const root = createRoot(document.querySelector('#app')!);
  t.after(async () => {
    await act(async () => root.unmount());
  });
  const selectRuntime = t.mock.fn(select);
  const ensureCatalog = t.mock.fn(async (_id: string, _retry: boolean) => {});
  const refresh = t.mock.fn();
  const props: Props = {
    identity: 'alice',
    profileId: 'pi',
    hidden: false,
    switching: false,
    chat,
    catalog,
    selectionPending: { current: false },
    sending: { current: false },
    modelSettingsRevision: 1,
    selectRuntime,
    ensureCatalog,
    refresh,
  };
  const render = (overrides: Partial<Props> = {}) =>
    act(async () =>
      root.render(
        <StrictMode>
          <Probe {...props} {...overrides} />
        </StrictMode>,
      ),
    );
  return { selectRuntime, ensureCatalog, refresh, render };
}

test('StrictMode and empty snapshot replay issue a single conditional Goal request per account and live load', async (t) => {
  const { render, selectRuntime } = fixture(t);
  await render();
  await render({ chat: { ...chat } });
  assert.equal(selectRuntime.mock.callCount(), 1);
  assert.deepEqual(selectRuntime.mock.calls[0]?.arguments, [
    'thread',
    { profileId: 'pi', fillMissingModel: true },
  ]);
  await render({ catalog: { ...catalog, generation: 2 } });
  await render({ identity: 'bob' });
  await render({ identity: 'bob', modelSettingsRevision: 2 });
  assert.equal(selectRuntime.mock.callCount(), 4);
  await render({ chat: { ...chat, model: { id: 'native' } } });
  await render();
  assert.equal(selectRuntime.mock.callCount(), 5);
});

test('hidden, busy, stale, empty and bound side chats never request a fill', async (t) => {
  const { render, selectRuntime } = fixture(t);
  for (const state of [
    { hidden: true },
    { switching: true },
    { selectionPending: { current: true } },
    { sending: { current: true } },
    { profileId: 'other' },
    { catalog: undefined },
    { catalog: { ...catalog, live: false } },
    { catalog: { ...catalog, error: 'offline' } },
    { catalog: { ...catalog, items: [] } },
    { catalog: { ...catalog, items: [{ ...catalog.items[0]!, available: false }] } },
    { chat: { ...chat, purpose: 'history', kind: 'openclaw', nativeSessionId: 'bound' } },
  ] satisfies Partial<Props>[])
    await render(state);
  assert.equal(selectRuntime.mock.callCount(), 0);
  assert.equal(
    canUseModelSelection({ historyKind: 'openclaw', bound: true, active: false, modelCount: 0 }),
    false,
  );
  await render({ chat: { ...chat, purpose: 'history' } });
  assert.equal(selectRuntime.mock.callCount(), 1);
});

test('a legacy Gateway rejection does not trigger unconditional selection or retry until recovery', async (t) => {
  const { render, selectRuntime, refresh } = fixture(t, async () => {
    throw Object.assign(Error('invalid_input'), { code: 'invalid_input' });
  });
  await render({ chat: { ...chat, purpose: 'main' } });
  await render({ chat: { ...chat, purpose: 'main' } });
  assert.equal(selectRuntime.mock.callCount(), 1);
  assert.equal(refresh.mock.callCount(), 0);
  await render({ catalog: { ...catalog, generation: 3 } });
  assert.equal(selectRuntime.mock.callCount(), 2);
  assert.ok(selectRuntime.mock.calls.every((call) => call.arguments[1].fillMissingModel === true));
});

test('a manual choice wins over a late fill, and missing cross-window external selections each refresh once', async (t) => {
  let resolve!: (snapshot: ChatSnapshot) => void;
  const pending = new Promise<ChatSnapshot>((done) => {
    resolve = done;
  });
  const { render, ensureCatalog, refresh } = fixture(t, () => pending);
  await render();
  for (const model of [
    { id: 'other', configurationId: 'external' },
    { id: 'other', accountProviderId: 'team' },
  ]) {
    await render({ chat: { ...chat, model } });
    await render({ chat: { ...chat, model }, catalog: { ...catalog, generation: 2 } });
  }
  resolve({ ...chat, model: { id: 'native' } });
  await act(async () => {
    await pending;
  });
  assert.equal(refresh.mock.callCount(), 0);
  assert.deepEqual(
    ensureCatalog.mock.calls.map((call) => call.arguments),
    [
      ['pi', true],
      ['pi', true],
    ],
  );
});
