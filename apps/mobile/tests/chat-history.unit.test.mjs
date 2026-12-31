import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MobileAppStateStore } from '../dist/state/app-state.js';
import { installTestStorage } from './connection-fixtures.mjs';

function page(conversationId, firstSeq, length = 40) {
  const lastSeq = firstSeq + length - 1;
  return {
    conversationId,
    purpose: conversationId === 'home' ? 'main' : 'history',
    cursor: String(lastSeq),
    messages: Array.from({ length }, (_, i) => ({
      id: conversationId + '-' + (firstSeq + i),
      role: 'assistant',
      text: 'Reply ' + (firstSeq + i),
    })),
    messageWindow: { firstSeq, lastSeq },
    hasEarlier: firstSeq > 1,
    events: [],
  };
}

test('mobile history paging follows the selected conversation and its current window', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  installTestStorage(t, db);
  const reads = [];
  const latest = new Map();
  let latestLimit, sync;
  const transport = {
    connect(callbacks) {
      sync = callbacks;
      return { close() {} };
    },
    async request(path) {
      const { pathname, searchParams } = new URL(path, 'https://example.test');
      if (pathname === '/v1/runtime-profiles') return [];
      if (pathname === '/v1/chat/sidechats') return { sessions: [] };
      if (pathname === '/v1/notifications' || pathname === '/v1/goals') return { items: [] };
      if (pathname === '/v1/chat/conversations/main') return { conversationId: 'home' };
      assert.ok(pathname.startsWith('/v1/chat/conversations/'));
      const id = pathname.split('/').at(-1);
      const before = searchParams.get('beforeSeq');
      if (!before) {
        latestLimit = Number(searchParams.get('limit'));
        if (latestLimit > 200) throw new Error('Invalid history cursor');
        const end = latest.get(id) ?? 5000;
        return typeof end === 'number' ? page(id, end - latestLimit + 1, latestLimit) : end;
      }
      const pending = Promise.withResolvers();
      reads.push({ id, before: Number(before), ...pending });
      return pending.promise;
    },
  };
  const appState = new MobileAppStateStore();
  const profile = { profileId: 'local', runtimeId: 'local', accountId: 'test' };
  const { epoch } = appState.activateScope(profile, 'agent');
  globalThis.mobileChatConnection = {
    session: { profile, epoch, agentId: 'agent', transport },
    appState,
    foregroundCount: 0,
  };
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (id !== './connection-manager') return next(id, context);
      const source =
        'export const useConnection=()=>globalThis.mobileChatConnection, isAuthError=()=>false';
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = { HTMLIFrameElement: class {}, document: {} };
  const root = createRoot({
    nodeType: 1,
    tagName: 'DIV',
    addEventListener() {},
    ownerDocument: { addEventListener() {} },
  });
  t.after(async () => {
    await act(async () => root.unmount());
    hooks.deregister();
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    delete globalThis.mobileChatConnection;
  });

  const { ChatCoordinatorProvider, useChatCoordinator } = await import(
    '../dist/session/chat-coordinator.js'
  );
  let chat;
  function Probe() {
    chat = useChatCoordinator();
    return null;
  }
  await act(async () =>
    root.render(createElement(ChatCoordinatorProvider, null, createElement(Probe))),
  );
  const open = (id) => act(async () => chat.openConversation(id));
  const load = () =>
    act(async () => {
      void chat.loadEarlierMessages();
    });

  await t.test(
    'repeated taps before the next render request a single page and allow retries',
    async () => {
      await open('long');
      await act(async () => {
        for (let i = 0; i < 5; i++) void chat.loadEarlierMessages();
      });
      const requests = reads.filter((read) => read.id === 'long');
      assert.equal(requests.length, 1);
      assert.equal(chat.loadingEarlier, true);
      await act(async () => requests[0].reject(new Error('offline')));
      assert.equal(chat.loadingEarlier, false);
      await load();
      assert.equal(reads.at(-1).before, 4961);
      await act(async () => reads.at(-1).resolve(page('long', 4921)));
      assert.equal(chat.snapshot.messages.length, 80);
      assert.equal(chat.snapshot.messages[0].id, 'long-4921');
    },
  );

  await t.test('a previous chat cannot start or finish paging in the current chat', async () => {
    await open('first');
    const retained = chat.loadEarlierMessages;
    await load();
    const old = reads.at(-1);
    const count = reads.length;
    await open('second');
    await act(async () => {
      void retained();
    });
    assert.equal(reads.length, count);
    await load();
    const current = reads.at(-1);
    assert.equal(current.id, 'second');
    await act(async () => old.resolve(page('first', 4921)));
    assert.equal(chat.loadingEarlier, true);
    assert.equal(chat.snapshot.messages[0].id, 'second-4961');
    await act(async () => current.resolve(page('second', 4921)));
    assert.equal(chat.snapshot.messages[0].id, 'second-4921');
    assert.equal(chat.loadingEarlier, false);
  });

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const refresh = () =>
    act(async () => {
      await chat.refreshCurrentChat();
      t.mock.timers.tick(100);
    });
  const cached = (id) =>
    JSON.parse(
      db.prepare('SELECT snapshot_json FROM scoped_snapshots WHERE conversation_id = ?').get(id)
        .snapshot_json,
    );
  const assertWindow = (snapshot, id, start, end) => {
    assert.equal(snapshot.conversationId, id);
    assert.equal(snapshot.messageWindow.firstSeq, start);
    assert.deepEqual(
      snapshot.messages.map((message) => message.id),
      Array.from({ length: end - start + 1 }, (_, i) => id + '-' + (start + i)),
    );
  };
  async function reopen(id, width) {
    await open(id);
    if (width === 80) {
      await load();
      await act(async () => reads.at(-1).resolve(page(id, 4921)));
      await refresh();
    }
    assertWindow(cached(id), id, 5001 - width, 5000);
    await open('other');
    const fresh = Promise.withResolvers();
    latest.set(id, fresh.promise);
    await open(id);
    assert.equal(chat.loading, true);
    assertWindow(chat.snapshot, id, 5001 - width, 5000);
    return fresh;
  }

  const orders = [
    ['window', false],
    ['window', true],
    ['page', false],
    ['page', true],
  ];
  for (const width of [40, 80]) {
    for (const [first, batched] of orders) {
      const timing = batched ? 'one batch' : 'separate batches';
      for (const start of [4961, 4962, 5000, 5041]) {
        const overlap = Math.max(0, 5001 - start);
        await t.test(
          `opening with ${width} cached and ${overlap} shared messages (${first} first, ${timing})`,
          async () => {
            const id = `cached-${width}-${first}-${batched}-${start}`;
            const fresh = await reopen(id, width);
            await load();
            const old = reads.at(-1);
            assert.equal(old.id, id);
            assert.equal(old.before, 5001 - width);
            const oldest = old.before - 40;
            const incoming = page(id, start);
            if (overlap === 40 && width === 80) {
              incoming.messages = structuredClone(chat.snapshot.messages.slice(-40));
            } else {
              incoming.messages[0].text = 'Edited';
              incoming.messages.at(-1).text = 'Latest reply';
            }
            const update = () => fresh.resolve(incoming);
            const finish = () => old.resolve(page(id, oldest));
            const [firstRead, secondRead] =
              first === 'window' ? [update, finish] : [finish, update];
            if (batched) {
              await act(async () => {
                firstRead();
                secondRead();
              });
            } else {
              await act(async () => firstRead());
              if (first === 'page') {
                assertWindow(chat.snapshot, id, oldest, 5000);
                assert.equal(chat.loadingEarlier, false);
              }
              await act(async () => secondRead());
            }
            assert.equal(chat.loadingEarlier, false);
            for (const snapshot of [chat.snapshot, cached(id)]) {
              assertWindow(snapshot, id, overlap ? oldest : start, start + 39);
              assert.deepEqual(snapshot.messages.slice(-40), incoming.messages);
            }
            if (overlap) {
              await load();
              assert.equal(reads.at(-1).before, oldest);
              await act(async () => reads.at(-1).resolve(page(id, oldest - 40)));
              assertWindow(chat.snapshot, id, oldest - 40, start + 39);
              return;
            }

            for (let before = 5041; before >= 4921; before -= 40) {
              await load();
              assert.equal(reads.at(-1).before, before);
              await act(async () => reads.at(-1).resolve(page(id, before - 40)));
              assertWindow(chat.snapshot, id, before - 40, 5080);
            }
            latest.set(id, 5081);
            await refresh();
            assert.ok(
              latestLimit <= 200,
              `Requested ${latestLimit} messages after four earlier pages`,
            );
            assert.equal(chat.snapshot.messages.at(-1).id, id + '-5081');
          },
        );
      }
    }
  }

  const changes = db.prepare('SELECT total_changes() AS count');
  for (const [first, batched] of orders) {
    const timing = batched ? 'one batch' : 'separate batches';
    await t.test(
      `a live edit survives paging and an offline reopen (${first} first, ${timing})`,
      async () => {
        const id = `live-${first}-${batched}`;
        await open(id);
        assert.equal(cached(id).cursor, '5000');
        const writes = changes.get().count;
        await load();
        const older = reads.at(-1);
        assert.equal(older.before, 4961);
        const live = Promise.withResolvers();
        latest.set(id, live.promise);
        latestLimit = undefined;
        await act(async () => {
          sync.onEvent({ type: 'invalidate', conversationIds: [id] });
          t.mock.timers.tick(100);
        });
        assert.equal(latestLimit, 40);
        const updated = page(id, 4961);
        updated.cursor = '5001';
        updated.messages.at(-1).text = 'Final reply';
        const update = () => live.resolve(updated);
        const finish = () => older.resolve(page(id, 4921));
        const [one, two] = first === 'window' ? [update, finish] : [finish, update];
        if (batched) {
          await act(async () => {
            one();
            two();
          });
        } else {
          await act(async () => one());
          await act(async () => two());
        }
        const rendered = chat.snapshot;
        assertWindow(rendered, id, 4921, 5000);
        const persisted = cached(id);
        await load();
        await act(async () => reads.at(-1).resolve(page(id, 4881)));
        assertWindow(chat.snapshot, id, 4881, 5000);
        const writeCount = changes.get().count - writes;

        await open('other');
        const offline = Promise.withResolvers();
        latest.set(id, offline.promise);
        await open(id);
        await act(async () => offline.reject(new Error('offline')));
        assert.equal(chat.chatError, 'offline');
        for (const snapshot of [rendered, persisted, chat.snapshot]) {
          assert.equal(snapshot.cursor, '5001');
          assert.equal(snapshot.messages.at(-1).text, 'Final reply');
        }
        assert.equal(writeCount, 1, 'only the live refresh should write to SQLite');
      },
    );
  }

  await t.test(
    'edits with an unchanged sync cursor still update both main chat cache keys',
    async () => {
      await act(async () => chat.openMainChat());
      const edited = page('home', 4961);
      assert.equal(edited.cursor, chat.snapshot.cursor);
      edited.messages.at(-1).text = 'Edited again';
      latest.set('home', edited);
      await refresh();
      for (const snapshot of [chat.snapshot, cached('home'), cached('main')]) {
        assert.equal(snapshot.messages.at(-1).text, 'Edited again');
      }
    },
  );

  await t.test('a normal reopen without paging still starts at the latest page', async () => {
    const id = 'no-paging';
    const fresh = await reopen(id, 80);
    await act(async () => fresh.resolve(page(id, 4961)));
    assertWindow(chat.snapshot, id, 4961, 5000);
    assertWindow(cached(id), id, 4961, 5000);
  });

  await t.test('a reused sequence number does not join a page to unrelated messages', async () => {
    const id = 'replaced';
    const fresh = await reopen(id, 40);
    await load();
    const old = reads.at(-1);
    const replacement = page(id, 4961);
    replacement.messages = page('new', 4961).messages;
    await act(async () => {
      fresh.resolve(replacement);
      old.resolve(page(id, 4921));
    });
    assert.deepEqual(chat.snapshot.messages, replacement.messages);
    assert.deepEqual(cached(id).messages, replacement.messages);
    await load();
    assert.equal(reads.at(-1).before, 4961);
    const next = { ...page('new', 4921), conversationId: id };
    await act(async () => reads.at(-1).resolve(next));
    assert.deepEqual(chat.snapshot.messages, [...next.messages, ...replacement.messages]);
  });

  await t.test(
    'a page for a different conversation cannot advance the selected cursor',
    async () => {
      const id = 'selected';
      await open(id);
      await load();
      await act(async () => reads.at(-1).resolve(page('unrelated', 4921)));
      assertWindow(chat.snapshot, id, 4961, 5000);
      assert.equal(chat.loadingEarlier, false);
      await load();
      assert.equal(reads.at(-1).before, 4961);
      await act(async () => reads.at(-1).resolve(page(id, 4921)));
      assertWindow(chat.snapshot, id, 4921, 5000);
    },
  );

  await t.test('one matching ID cannot bridge a break in the cached suffix', async () => {
    const id = 'broken';
    const fresh = await reopen(id, 80);
    await load();
    await act(async () => reads.at(-1).resolve(page(id, 4881)));
    const changed = page(id, 4961);
    changed.messages[10].id = 'replacement';
    await act(async () => fresh.resolve(changed));
    assert.deepEqual(chat.snapshot.messages, changed.messages);
    assert.deepEqual(cached(id).messages, changed.messages);
    await load();
    assert.equal(reads.at(-1).before, 4961);
    await act(async () => reads.at(-1).resolve(page(id, 4921)));
  });

  await t.test(
    'switching away and back discards both previous reads without unlocking a new one',
    async () => {
      const id = 'switch';
      const previous = await reopen(id, 80);
      await load();
      const old = reads.at(-1);
      await open('different');
      const active = Promise.withResolvers();
      latest.set(id, active.promise);
      await open(id);
      await load();
      const current = reads.at(-1);
      assert.notEqual(current, old);
      await act(async () => {
        previous.resolve(page(id, 4962));
        old.resolve(page(id, 4881));
      });
      assert.equal(chat.loadingEarlier, true);
      assertWindow(chat.snapshot, id, 4921, 5000);
      assertWindow(cached(id), id, 4921, 5000);
      assertWindow(cached('different'), 'different', 4961, 5000);
      await act(async () => current.resolve(page(id, 4881)));
      await act(async () => active.resolve(page(id, 4961)));
      assertWindow(chat.snapshot, id, 4881, 5000);
      assertWindow(cached(id), id, 4881, 5000);
    },
  );

  await t.test('retrying a failed open releases the previous page request', async () => {
    await open('retry');
    await open('other');
    const failed = Promise.withResolvers();
    latest.set('retry', failed.promise);
    await open('retry');
    await act(async () => failed.reject(new Error('unavailable')));
    assert.equal(chat.chatError, 'unavailable');
    await load();
    const old = reads.at(-1);
    latest.delete('retry');
    await act(async () => chat.refreshCurrentChat());
    assert.equal(chat.loadingEarlier, false);
    await load();
    const current = reads.at(-1);
    assert.notEqual(current, old);
    await act(async () => old.reject(new Error('late failure')));
    assert.equal(chat.loadingEarlier, true);
    await act(async () => current.resolve(page('retry', 4921)));
    assert.equal(chat.snapshot.messages[0].id, 'retry-4921');
    assert.equal(chat.loadingEarlier, false);
  });
});
