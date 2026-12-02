import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createChatClient, createSyncConnection } from '../dist/index.js';

async function until(check) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('sync condition timed out');
}
const baseline = (cursor = 'stream:1') => ({
  type: 'snapshot',
  snapshot: { cursor, conversations: [], messages: [], turns: [] },
});
const change = (cursor, conversationId = 'main') => ({
  type: 'change',
  change: {
    type: 'message.created',
    cursor,
    message: { conversationId, messageId: cursor, role: 'assistant', text: cursor },
  },
});
function transport() {
  const attempts = [];
  return {
    attempts,
    open(cursor, receiver) {
      const attempt = { cursor, receiver, closed: false };
      attempts.push(attempt);
      return {
        close: () => {
          attempt.closed = true;
        },
        ping() {},
      };
    },
  };
}

test('refresh after a runtime switch discards the in-flight projection on the same connection', async (t) => {
  const wire = transport();
  const oldProjection = Promise.withResolvers();
  const snapshots = [];
  let requests = 0;
  const client = createChatClient({
    connect: (options) => createSyncConnection(wire.open, options),
    async request() {
      return ++requests === 1 ? oldProjection.promise : { profileId: 'opencode' };
    },
  });
  t.after(() => client.close());
  const watch = client.watch('main', {
    cursor: 'stream:4',
    onState() {},
    onSnapshot: (snapshot) => snapshots.push(snapshot),
  });
  wire.attempts[0].receiver.message({ type: 'caught_up', cursor: 'stream:4' });
  wire.attempts[0].receiver.message({ type: 'invalidate', cursor: 'stream:5' });
  await until(() => requests === 1);
  watch.refresh();
  oldProjection.resolve({ profileId: 'codex' });
  await until(() => snapshots.length > 0);
  assert.deepEqual(snapshots, [{ profileId: 'opencode' }]);
  assert.equal(wire.attempts.length, 1);
});

test('sync drains async consumers before reconnect and resumes only the committed cursor', async (t) => {
  const wire = transport();
  const gate = Promise.withResolvers();
  const events = [];
  const connection = createSyncConnection(wire.open, {
    onState() {},
    async onEvent(event) {
      if (event.type === 'change') await gate.promise;
      events.push(event);
    },
  });
  t.after(() => connection.close());
  wire.attempts[0].receiver.message(baseline());
  await until(() => connection.cursor() === 'stream:1');
  wire.attempts[0].receiver.message(change('stream:2'));
  wire.attempts[0].receiver.close();
  await delay(550);
  assert.equal(wire.attempts.length, 1, 'cannot reconnect before consumer commits');
  assert.equal(connection.cursor(), 'stream:1');
  gate.resolve();
  await until(() => wire.attempts.length === 2);
  assert.equal(wire.attempts[1].cursor, 'stream:2');
  wire.attempts[0].receiver.message(change('stream:999'));
  await delay(20);
  assert.equal(connection.cursor(), 'stream:2');
  assert.equal(events.length, 2, 'old socket cannot deliver into the new generation');
});

test('consumer failure replays the uncommitted change; expired cursors reset and auth failure stops', async (t) => {
  const wire = transport();
  let reject = true;
  const connection = createSyncConnection(wire.open, {
    onState() {},
    onError() {},
    onEvent(event) {
      if (event.type === 'change' && reject) {
        reject = false;
        throw new Error('apply failed');
      }
    },
  });
  t.after(() => connection.close());
  wire.attempts[0].receiver.message(baseline());
  await until(() => connection.cursor() === 'stream:1');
  wire.attempts[0].receiver.message(change('stream:2'));
  wire.attempts[0].receiver.message({ type: 'caught_up', cursor: 'stream:3' });
  await until(() => wire.attempts.length === 2);
  assert.equal(wire.attempts[1].cursor, 'stream:1');
  wire.attempts[1].receiver.message({
    type: 'error',
    code: 'cursor_expired',
    message: 'expired',
    requestId: 'id',
  });
  await until(() => wire.attempts.length === 3);
  assert.equal(wire.attempts[2].cursor, undefined);
  wire.attempts[2].receiver.message({
    type: 'error',
    code: 'unauthenticated',
    message: 'expired',
    requestId: 'id',
  });
  await delay(1100);
  assert.equal(wire.attempts.length, 3);
  assert.equal(wire.attempts[2].closed, true);
});

test('terminal sync authentication failure also stops pending snapshot retries', async (t) => {
  let receiver;
  let reads = 0;
  const held = Promise.withResolvers();
  const client = createChatClient({
    connect(options) {
      receiver = options;
      return { close() {}, ping() {}, cursor() {} };
    },
    async request() {
      reads++;
      await held.promise;
      throw new Error('unauthenticated');
    },
  });
  t.after(() => client.close());
  const watch = client.watch('main', {
    onState() {},
    onSnapshot() {
      assert.fail('must not apply a stale snapshot');
    },
    onError() {},
  });
  receiver.onEvent(baseline());
  await until(() => reads === 1);
  receiver.onState('disconnected');
  held.resolve();
  watch.refresh();
  await delay(650);
  assert.equal(reads, 1);
});
