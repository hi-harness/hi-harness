import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';

const alice = {
  scope: { tenantId: 't1', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};
const conversationId = 'c1';
const at = '2026-01-01T00:00:00.000Z';
const bindingA = { bindingId: 'b-a', sessionEpoch: 1, acceptedThroughSeq: 1 };

function request(turnId, binding) {
  return {
    requestKey: turnId,
    owner: { kind: 'conversation', conversationId },
    triggerMessageId: 'm-' + turnId,
    triggerText: 'hello',
    context: {
      owner: { kind: 'conversation', conversationId },
      scope: alice.scope,
      instruction: 'x'.repeat(54_000),
    },
    runtimeProfileId: 'debug',
    sessionPolicy: 'reuse_main',
    ...(binding ? { binding } : {}),
  };
}

function work(turnId, { phase = 'settled', state = 'succeeded', runId, binding } = {}) {
  return {
    view: {
      turnId,
      conversationId,
      messageId: 'm-' + turnId,
      state,
      ...(runId ? { runId } : {}),
      updatedAt: at,
    },
    origin: alice,
    clientMessageId: 'client-' + turnId,
    phase,
    request: request(turnId, binding),
    ...(runId ? { attemptId: 'a-' + turnId } : {}),
    cancelRequested: false,
    receipts: {},
    outputIds: [],
  };
}

function update(turnId, { binding = bindingA, state = 'succeeded', resultId } = {}) {
  return {
    scope: alice.scope,
    resultId: resultId ?? 'res-' + turnId + '-' + state,
    runId: 'r-' + turnId,
    attemptId: 'a-' + turnId,
    owner: { kind: 'conversation', conversationId },
    state,
    binding,
    outputs: [],
  };
}

async function open(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'hh-work-requests-'));
  const storage = await openSqliteStorage(path.join(directory, 'state.sqlite'));
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return storage;
}

function service(t, storage, deps = {}) {
  const conversations = createConversationService({
    storage,
    runtimeProfileId: 'debug',
    pollIntervalMs: 10,
    authorizeDispatch: async () => {},
    ...deps,
  });
  t.after(() => conversations.close());
  return conversations;
}

const get = (storage, collection, id) => storage.transaction(alice, (tx) => tx.get(collection, id));

async function eventually(check) {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition not reached');
}

test('a frozen unsettled request is resubmitted verbatim, then deleted on settle', async (t) => {
  const storage = await open(t);
  const { request: frozen, ...turnState } = work('t1', { phase: 'dispatching', state: 'starting' });
  await storage.transaction(alice, async (tx) => {
    await tx.put('conversation-views', {
      id: conversationId,
      expectedRevision: null,
      value: {
        accountId: 'alice',
        agentId: 'default',
        conversationId,
        title: 'test',
        createdAt: at,
      },
    });
    await tx.put('conversation-messages', {
      id: JSON.stringify([conversationId, 1]),
      expectedRevision: null,
      value: {
        messageId: turnState.view.messageId,
        conversationId,
        seq: 1,
        role: 'user',
        text: 'hello',
        createdAt: at,
      },
    });
    await tx.put('conversation-work-requests', { id: 't1', expectedRevision: null, value: frozen });
    await tx.put('conversation-work', {
      id: 't1',
      expectedRevision: null,
      value: {
        ...turnState,
        requestRef: {
          fingerprint: createHash('sha256').update(JSON.stringify(frozen)).digest('hex'),
        },
      },
    });
  });
  const submitted = [];
  const conversations = service(t, storage, {
    context: {
      async compile() {
        throw new Error('a frozen request must never be recompiled');
      },
    },
    execution: {
      async submit(_context, input) {
        submitted.push(input);
        return update('t1');
      },
      async reconcile() {
        throw new Error('no runId was recorded');
      },
      async cancel() {
        throw new Error('not cancelled');
      },
    },
  });

  await conversations.resume(alice);
  await eventually(
    async () => (await conversations.getRun(alice, 'r-t1').catch(() => null))?.state,
  );
  assert.equal((await conversations.getRun(alice, 'r-t1')).state, 'succeeded');
  assert.deepEqual(submitted, [frozen]);

  assert.equal(await get(storage, 'conversation-work-requests', 't1'), null);
  const turn = await get(storage, 'conversation-work', 't1');
  assert.deepEqual(turn.value.requestRef.binding, undefined);
  assert.equal(turn.value.phase, 'settled');
});
