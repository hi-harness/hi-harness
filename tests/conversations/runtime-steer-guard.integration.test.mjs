import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';

const alice = {
  scope: { tenantId: 't1', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};

async function openStorage(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'hh-runtime-steer-guard-'));
  const storage = await openSqliteStorage(path.join(directory, 'state.sqlite'));
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return storage;
}

async function eventually(check) {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition not reached');
}

function createHarness(t, storage) {
  const submitted = [];
  const steered = [];
  let activeRunResolve;
  let seq = 0;
  let currentRunId;
  const runStates = new Map();

  const conversations = createConversationService({
    storage,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
    authorizeDispatch: async () => {},
    context: {
      async compile(_context, input) {
        return {
          owner: { kind: 'conversation', conversationId: input.conversation.conversationId },
          scope: alice.scope,
          instruction: input.trigger.text,
          runtime: {
            ...(input.conversation.runtimeModel ? { model: input.conversation.runtimeModel } : {}),
          },
        };
      },
    },
    execution: {
      async submit(_context, request) {
        seq += 1;
        const runId = 'run-' + seq;
        currentRunId = runId;
        submitted.push(request);
        const state = {
          scope: alice.scope,
          resultId: 'res-' + seq + '-running',
          runId,
          attemptId: 'att-' + seq,
          owner: request.owner,
          state: 'running',
          binding: { bindingId: 'bind-' + seq, sessionEpoch: seq, acceptedThroughSeq: seq },
          outputs: [],
        };
        runStates.set(runId, state);
        return state;
      },
      async reconcile(_context, runId) {
        return runStates.get(runId);
      },
      async canSteerCurrent() {
        return true;
      },
      async steer(_context, runId, instruction) {
        steered.push({ runId, instruction });
        return { status: 'accepted' };
      },
      async cancel() {
        throw new Error('unexpected cancel');
      },
    },
  });
  t.after(() => conversations.close());

  function completeCurrentRun(text = 'done') {
    const runId = currentRunId;
    const prev = runStates.get(runId);
    runStates.set(runId, {
      ...prev,
      resultId: prev.resultId + '-done',
      state: 'succeeded',
      outputs: [{ outputItemId: 'out-' + runId, text }],
    });
    activeRunResolve?.();
  }

  return { conversations, submitted, steered, completeCurrentRun };
}

test('does not steer into an active run after switching runtime profile or model', async (t) => {
  const storage = await openStorage(t);
  const { conversations, submitted, steered, completeCurrentRun } = createHarness(t, storage);

  const main = await conversations.main(alice, {
    clientConversationId: 'main',
    title: 'Main',
  });
  await conversations.selectProfile(alice, main.conversationId, 'codex', { id: 'gpt-5.6-luna' });

  await conversations.deliver(alice, {
    conversationId: main.conversationId,
    clientMessageId: 'msg-1',
    text: 'background event on codex',
    wake: 'now',
    trigger: { kind: 'event', sourceId: 'evt-1', summary: 'evt' },
  });
  await eventually(() => submitted.length === 1);
  assert.equal(submitted[0].runtimeProfileId, 'codex');

  // Switch the conversation to Antigravity while the Codex run is still running.
  await conversations.selectProfile(alice, main.conversationId, 'antigravity', {
    id: 'gemini-4-hydrogen-medium',
  });

  const admission = await conversations.eventDeliveryAdmission(alice, main.conversationId, 'evt-2');
  assert.equal(admission.status, 'deferred');

  const receipt = await conversations.deliver(alice, {
    conversationId: main.conversationId,
    clientMessageId: 'msg-2',
    text: 'which model are you',
    wake: 'now',
  });
  assert.equal(receipt.status, 'queued');
  assert.equal(steered.length, 0);

  // Finish the old Codex run; the queued human turn must now dispatch on Antigravity.
  completeCurrentRun('codex finished');
  await eventually(
    async () =>
      (await conversations.getRun(alice, 'run-1').catch(() => null))?.state === 'succeeded',
  );
  await eventually(() => submitted.length === 2);
  assert.equal(submitted[1].runtimeProfileId, 'antigravity');
  assert.deepEqual(submitted[1].context.runtime?.model, { id: 'gemini-4-hydrogen-medium' });
  completeCurrentRun('gemini response');
  await eventually(
    async () =>
      (await conversations.getRun(alice, 'run-2').catch(() => null))?.state === 'succeeded',
  );

  // Same runtime profile, different model must also queue instead of steering the previous model's run.
  await conversations.deliver(alice, {
    conversationId: main.conversationId,
    clientMessageId: 'msg-3',
    text: 'first antigravity turn',
    wake: 'now',
  });
  await eventually(() => submitted.length === 3);
  await conversations.selectProfile(alice, main.conversationId, 'antigravity', {
    id: 'gemini-4-neon-high',
  });
  const modelSwitchReceipt = await conversations.deliver(alice, {
    conversationId: main.conversationId,
    clientMessageId: 'msg-4',
    text: 'now answer with neon',
    wake: 'now',
  });
  assert.equal(modelSwitchReceipt.status, 'queued');
  assert.equal(steered.length, 0);
  completeCurrentRun();
  await eventually(
    async () =>
      (await conversations.getRun(alice, 'run-3').catch(() => null))?.state === 'succeeded',
  );
  await eventually(() => submitted.length === 4);
  assert.deepEqual(submitted[3].context.runtime?.model, { id: 'gemini-4-neon-high' });

  // Matching runtime and model keeps steering active runs as before.
  const sameSelectionReceipt = await conversations.deliver(alice, {
    conversationId: main.conversationId,
    clientMessageId: 'msg-5',
    text: 'follow-up on same model',
    wake: 'now',
  });
  assert.equal(sameSelectionReceipt.status, 'steering');
  assert.equal(steered.length, 1);
  assert.equal(steered[0].instruction, 'follow-up on same model');
  completeCurrentRun();
});
