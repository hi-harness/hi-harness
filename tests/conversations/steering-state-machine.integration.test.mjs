import { Harness, formatReferenceContent } from '../../packages/harness-adapter/dist/index.js';
import { fixtureCapabilities } from '../../packages/harness-adapter/tests/driver-capabilities.mjs';
import { createHarnessRuntime, runHarnessInference } from '@hi-harness/execution';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createGoalToolService } from '../../packages/tools/dist/index.js';
import { createRuntimeHost } from '../../apps/runtime-service/dist/harnesses.js';
import { createRuntimeConversationService } from '../../packages/conversations/dist/index.js';
import { compileConversationContext } from '../../packages/context/dist/index.js';
import { acpReferences } from '../../packages/runtime/dist/index.js';
import { conversationMessageKey } from '../../packages/storage/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';
import { createChatClient, createGatewayClient } from '../../packages/client-sdk/dist/index.js';

const owner = {
  scope: { tenantId: 'default', accountId: 'default', agentId: 'default' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};

const userReference = (...texts) =>
  formatReferenceContent(texts.map((text) => ({ role: 'user', text })));

async function createHarnessFixture(t, customDir) {
  const dir = customDir ?? (await mkdtemp(tmpdir() + '/hh-steer-sm-'));
  const storage = await openSqliteStorage({ dataRoot: dir });
  const calls = {
    dispatch: 0,
    inputs: [],
    steers: [],
    steerStarted: Promise.withResolvers(),
    steerGate: Promise.withResolvers(),
    receipt: { status: 'accepted' },
    executions: [],
  };
  let runGate = Promise.withResolvers();
  const driver = {
    name: 'codex',
    describeCapabilities: async () => fixtureCapabilities(),
    capabilities: {
      tools: true,
      systemPrompt: true,
      resume: true,
      events: true,
      sessionCwd: true,
      permission: true,
      modelSelection: true,
    },
    describe: async () => ({
      name: 'codex',
      version: 'fixture',
      availability: 'ready',
      capabilities: {
        tools: true,
        systemPrompt: true,
        resume: true,
        events: true,
        interrupt: true,
        steer: true,
        currentRunSteer: true,
        nativeApprovals: false,
      },
    }),
    listModels: async () => [{ id: 'first', name: 'First', source: 'native' }],
    create: async () => randomUUID(),
    resume: async () => {},
    close: async () => {},
    dispose: async () => {},
    interrupt: async () => runGate.resolve(),
    steer: async (nativeSessionId, nativeRunId, input, options) => {
      calls.steers.push({ nativeSessionId, nativeRunId, input, options });
      calls.steerStarted.resolve();
      await calls.steerGate.promise;
      return typeof calls.receipt === 'function' ? calls.receipt(options) : calls.receipt;
    },
    run: async (_session, input, _invoke, _signal, execution) => {
      calls.dispatch++;
      calls.inputs.push(input);
      calls.executions.push(execution);
      const nativeId = randomUUID();
      execution.started(nativeId);
      await runGate.promise;
      runGate = Promise.withResolvers();
      return { nativeId, status: 'completed', text: 'done:' + calls.dispatch };
    },
  };
  const tools = createGoalToolService(storage, { names: ['goals_list', 'goals_get'] });
  const source = { id: 'fixture:codex', profileId: 'codex', label: 'Fixture' };
  const host = createRuntimeHost({
    bindRuntime: createHarnessRuntime,
    completeInference: runHarnessInference,
    profiles: [
      {
        profileId: 'codex',
        kind: 'codex',
        hostId: 'local',
        principalId: 'alice',
        scope: owner.scope,
        sidechat: true,
        nativeHistory: true,
        useConversationTranscript: true,
        referenceSource: {
          ...source,
          open: () => assert.fail('Local references must not read native history'),
          provider: (resource, readTranscript) =>
            acpReferences(source, resource, { readTranscript }),
        },
        artifactRoot: dir,
        driver: { kind: 'registered', create: () => new Harness(driver) },
        defaultPermission: 'auto',
      },
    ],
    tools,
    systemPrompt: 'Steering state machine fixture',
  });
  const { chat, conversations, referenceProviders } = createRuntimeConversationService({
    storage,
    runtimes: host,
    context: {
      async compile(...args) {
        await calls.beforeCompile?.();
        return compileConversationContext(...args);
      },
    },
  });
  const api = {
    main: (profileId) => chat.main(owner, profileId),
    send: (conversationId, text, clientMessageId) =>
      chat.append(owner, { conversationId, text, clientMessageId }),
    get: (conversationId) => chat.get(owner, conversationId),
    reference: async (id) => (await referenceProviders(owner)[0].read({ id })).content,
  };
  let closing;
  const closeAll = () =>
    (closing ??= (async () => {
      calls.steerGate.resolve();
      runGate.resolve();
      await chat.close();
      await host.close();
      await storage.close();
    })());
  t.after(async () => {
    await closeAll();
    if (!customDir) await rm(dir, { recursive: true, force: true });
  });
  return {
    dir,
    storage,
    api,
    chat,
    conversations,
    calls,
    resolveRun: () => runGate.resolve(),
    closeAll,
  };
}

async function waitForRunning(api, id) {
  for (let n = 0; n < 150; n++) {
    const snap = await api.get(id);
    if (snap.status === 'running') return snap;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for running');
}

async function waitForTerminal(api, id, minRuns = 1) {
  for (let n = 0; n < 150; n++) {
    const snap = await api.get(id);
    if (
      snap.runs.length >= minRuns &&
      ['succeeded', 'failed', 'cancelled', 'unknown_outcome'].includes(snap.status)
    ) {
      return snap;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for terminal');
}

async function followUpFixture(t) {
  const f = await createHarnessFixture(t);
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      conversations: f.conversations,
      services: { conversations: f.chat },
      authenticate: async () => owner,
      status: { protocolVersion: 1, persistence: 'sqlite', execution: 'external' },
    },
  );
  t.after(() => gateway.close());
  const transport = createGatewayClient({
    baseUrl: gateway.url,
    token: 'synthetic-follow-up-test',
  });
  const client = createChatClient({
    request: (path, method = 'GET', body) => transport.request(method, path, body),
  });
  const { conversationId: id } = await f.api.main('codex');
  await client.queueFollowUp(id, 'First task', 'p1');
  const { runId } = await waitForRunning(f.api, id);
  const enqueue = (text, key) => client.queueFollowUp(id, text, key);
  return { ...f, id, runId, client, transport, enqueue };
}

test('follow-ups wait for separate turns in order and replaying the submission keeps its original place', async (t) => {
  const f = await followUpFixture(t);
  const first = await f.enqueue('Second task', 'p2');
  const second = await f.enqueue('Third task', 'p3');
  const repeated = await f.enqueue('Second task', 'p2');
  const ids = second.messages
    .filter((message) => ['p2', 'p3'].includes(message.clientMessageId))
    .map((message) => message.id);
  assert.equal(ids.length, 2);
  assert.deepEqual(first.queuedFollowUpIds, [ids[0]]);
  assert.deepEqual(repeated.queuedFollowUpIds, ids);
  assert.deepEqual((await f.client.get(f.id)).queuedFollowUpIds, ids);
  assert.equal(f.calls.steers.length, 0);
  assert.equal(f.calls.dispatch, 1);
  f.resolveRun();
  await t.waitFor(() => assert.equal(f.calls.dispatch, 2));
  assert.match(f.calls.inputs[1], /Second task/);
  assert.doesNotMatch(f.calls.inputs[1], /Third task/);
  assert.deepEqual((await f.api.get(f.id)).queuedFollowUpIds, [ids[1]]);
  await assert.rejects(f.client.steerFollowUp(f.id, f.runId, ids[1]), { status: 409 });
  f.resolveRun();
  await t.waitFor(() => assert.equal(f.calls.dispatch, 3));
  assert.match(f.calls.inputs[2], /Third task/);
  f.resolveRun();
  const done = await waitForTerminal(f.api, f.id, 3);
  assert.equal(done.queuedFollowUpIds, undefined);
  assert.equal(f.calls.steers.length, 0);
});

test('Steer claims a saved input exactly once across concurrent clicks and response retries', async (t) => {
  const f = await followUpFixture(t);
  const queued = await f.client.queueFollowUp(f.id, 'Stored instruction', 'p2', 'Display label');
  const [messageId] = queued.queuedFollowUpIds;
  const promote = () => f.client.steerFollowUp(f.id, f.runId, messageId);
  const first = promote();
  await f.calls.steerStarted.promise;
  const second = promote();
  assert.equal(f.calls.steers[0].options.inputId, messageId);
  assert.match(f.calls.steers[0].input, /Stored instruction/);
  assert.equal((await f.client.get(f.id)).queuedFollowUpIds, undefined);
  f.calls.steerGate.resolve();
  for (const result of await Promise.all([first, second, promote()]))
    assert.deepEqual(result, { status: 'accepted' });
  const repeated = await f.client.queueFollowUp(f.id, 'Stored instruction', 'p2', 'Display label');
  assert.equal(repeated.messages.filter((m) => m.id === messageId).length, 1);
  assert.equal(
    repeated.messages.find((m) => m.id === messageId).steering.receipt.status,
    'accepted',
  );
  f.resolveRun();
  const done = await waitForTerminal(f.api, f.id);
  assert.equal(done.status, 'succeeded');
  assert.equal(f.calls.steers.length, 1);
  assert.equal(f.calls.dispatch, 1);
});

test('an interrupted transport after dispatch leaves a single unconfirmed message and no fallback turn', async (t) => {
  const f = await followUpFixture(t);
  f.calls.receipt = () => {
    throw new Error('connection closed after writing');
  };
  f.calls.steerGate.resolve();
  const {
    queuedFollowUpIds: [messageId],
  } = await f.enqueue('Only once', 'p2');
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await f.client.steerFollowUp(f.id, f.runId, messageId), { status: 'unknown' });
  f.resolveRun();
  const done = await waitForTerminal(f.api, f.id);
  assert.equal(done.queuedFollowUpIds, undefined);
  assert.equal(done.messages.find((m) => m.id === messageId).steering.receipt.status, 'unknown');
  assert.equal(f.calls.steers.length, 1);
  assert.equal(f.calls.dispatch, 1);
});

test('cancelling a follow-up while context is being prepared prevents a native Steer call', async (t) => {
  const f = await followUpFixture(t);
  const {
    queuedFollowUpIds: [messageId],
  } = await f.enqueue('Stop before delivery', 'p2');
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.calls.beforeCompile = () => {
    started.resolve();
    return release.promise;
  };
  const result = f.client.steerFollowUp(f.id, f.runId, messageId);
  await started.promise;
  try {
    const { turns } = await f.conversations.runtimeState(owner, f.id);
    const { turnId } = turns.find((turn) => turn.messageId === messageId);
    await f.conversations.cancelTurn(owner, f.id, turnId);
  } finally {
    release.resolve();
    f.calls.steerGate.resolve();
  }
  assert.deepEqual(await result, { status: 'not_supported' });
  f.resolveRun();
  const done = await waitForTerminal(f.api, f.id);
  assert.equal(done.queuedFollowUpIds, undefined);
  assert.equal(f.calls.steers.length, 0);
  assert.equal(f.calls.dispatch, 1);
});

test('cancellation during Steer prevents a late rejection from reviving the queued turn', async (t) => {
  const f = await followUpFixture(t);
  f.calls.receipt = { status: 'not_supported' };
  const {
    queuedFollowUpIds: [messageId],
  } = await f.enqueue('Do not replay', 'p2');
  const result = f.client.steerFollowUp(f.id, f.runId, messageId);
  await f.calls.steerStarted.promise;
  const { turns } = await f.conversations.runtimeState(owner, f.id);
  const { turnId } = turns.find((turn) => turn.messageId === messageId);
  await f.conversations.cancelTurn(owner, f.id, turnId);
  f.calls.steerGate.resolve();
  assert.deepEqual(await result, { status: 'not_supported' });
  f.resolveRun();
  const done = await waitForTerminal(f.api, f.id);
  assert.equal(done.queuedFollowUpIds, undefined);
  assert.equal(f.calls.dispatch, 1);
});

test('a rejected Steer keeps the original turn ahead of later follow-ups', async (t) => {
  const f = await followUpFixture(t);
  f.calls.receipt = { status: 'not_supported' };
  f.calls.steerGate.resolve();
  await f.enqueue('Second task', 'p2');
  const { queuedFollowUpIds: ids } = await f.enqueue('Third task', 'p3');
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await f.client.steerFollowUp(f.id, f.runId, ids[0]), {
      status: 'not_supported',
    });
  assert.equal(f.calls.steers.length, 1);
  assert.deepEqual((await f.client.get(f.id)).queuedFollowUpIds, ids);
  f.resolveRun();
  await t.waitFor(() => assert.equal(f.calls.dispatch, 2));
  assert.match(f.calls.inputs[1], /Second task/);
  assert.doesNotMatch(f.calls.inputs[1], /Third task/);
  f.resolveRun();
  await t.waitFor(() => assert.equal(f.calls.dispatch, 3));
  assert.match(f.calls.inputs[2], /Third task/);
  f.resolveRun();
  await waitForTerminal(f.api, f.id, 3);
});

test('an uncertain Steer does not run twice and only a definitive late rejection restores the queued turn', async (t) => {
  const f = await followUpFixture(t);
  f.calls.receipt = { status: 'unknown' };
  f.calls.steerGate.resolve();
  const {
    queuedFollowUpIds: [messageId],
  } = await f.enqueue('Follow-up task', 'p2');
  const promote = () => f.client.steerFollowUp(f.id, f.runId, messageId);
  assert.deepEqual(await promote(), { status: 'unknown' });
  assert.deepEqual(await promote(), { status: 'unknown' });
  const page = await f.client.get(f.id);
  assert.equal(page.queuedFollowUpIds, undefined);
  assert.equal(page.messages.find((m) => m.id === messageId).steering.receipt.status, 'unknown');
  assert.equal(f.calls.steers.length, 1);
  const { inputId, attemptId } = f.calls.steers[0].options;
  for (let i = 0; i < 2; i++)
    f.calls.executions[0].emit({
      type: 'steer.updated',
      inputId,
      attemptId,
      receipt: { status: 'not_supported' },
    });
  await t.waitFor(async () =>
    assert.deepEqual((await f.api.get(f.id)).queuedFollowUpIds, [messageId]),
  );
  f.resolveRun();
  await t.waitFor(() => assert.equal(f.calls.dispatch, 2));
  f.resolveRun();
  await waitForTerminal(f.api, f.id, 2);
  assert.equal(f.calls.dispatch, 2);
});

test('Steer rejects other principals, stale runs and edited payloads, and cannot redirect an ordinary turn', async (t) => {
  const f = await followUpFixture(t);
  const {
    queuedFollowUpIds: [messageId],
  } = await f.enqueue('Next task', 'p2');
  await assert.rejects(
    f.chat.steerFollowUp(
      { ...owner, principalId: 'other' },
      { conversationId: f.id, runId: f.runId, messageId },
    ),
    { code: 'forbidden' },
  );
  await assert.rejects(f.client.steerFollowUp(f.id, 'stale', messageId), { status: 409 });
  await assert.rejects(
    f.transport.request('POST', '/v1/chat/conversations/' + f.id + '/steer-follow-up', {
      messageId,
      runId: f.runId,
      text: 'Altered',
    }),
    { status: 400 },
  );
  const regular = await f.conversations.deliver(owner, {
    conversationId: f.id,
    clientMessageId: 'other',
    text: 'Reserved',
    wake: 'now',
    steer: false,
  });
  await assert.rejects(f.client.steerFollowUp(f.id, f.runId, regular.message.messageId), {
    status: 409,
  });
  assert.equal(f.calls.steers.length, 0);
  assert.deepEqual((await f.api.get(f.id)).queuedFollowUpIds, [messageId]);
  await f.chat.interrupt(owner, f.id);
});

test('late steer_updated not_supported after unknown timeout queues wake=now once and ignores duplicates', async (t) => {
  const f = await createHarnessFixture(t);
  f.calls.receipt = { status: 'unknown' };
  f.calls.steerGate.resolve();

  const { conversationId: id } = await f.api.main('codex');
  await f.api.send(id, 'First task', 'p1');
  await waitForRunning(f.api, id);

  const delivered = await f.conversations.deliver(owner, {
    conversationId: id,
    clientMessageId: 'p2',
    text: 'Fallback followup',
    wake: 'now',
  });
  assert.equal(delivered.status, 'steering');
  assert.equal(delivered.message.steering?.receipt?.status, 'unknown');
  assert.equal(f.calls.steers.length, 1);

  const steerCall = f.calls.steers[0];
  const execution = f.calls.executions[0];
  assert.ok(steerCall.options?.inputId);
  assert.ok(steerCall.options?.attemptId);
  const expected = userReference('First task', 'Fallback followup');
  assert.equal(await f.api.reference(steerCall.nativeSessionId), expected);

  // Emit late rejection and a duplicate rejection right after.
  execution.emit({
    type: 'steer.updated',
    inputId: steerCall.options.inputId,
    attemptId: steerCall.options.attemptId,
    receipt: { status: 'not_supported', disposition: 'next-turn', reason: 'steer_rejected' },
  });
  execution.emit({
    type: 'steer.updated',
    inputId: steerCall.options.inputId,
    attemptId: steerCall.options.attemptId,
    receipt: { status: 'not_supported', disposition: 'next-turn', reason: 'steer_rejected' },
  });

  // Finish run 1, wait for run 2 to dispatch, then finish run 2.
  f.resolveRun();
  for (let n = 0; n < 100; n++) {
    if (f.calls.dispatch >= 2) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  f.resolveRun();
  const snap = await waitForTerminal(f.api, id, 2);
  assert.equal(snap.status, 'succeeded');
  assert.equal(f.calls.dispatch, 2);
  assert.equal(snap.runs.length, 2);
  const followupMsg = snap.messages.find((m) => m.text === 'Fallback followup');
  assert.equal(followupMsg?.steering, undefined);
  assert.equal(await f.api.reference(snap.nativeSessionId), expected);
});

test('late steer_updated accepted after unknown updates message and never re-dispatches', async (t) => {
  const f = await createHarnessFixture(t);
  f.calls.receipt = { status: 'unknown' };

  const { conversationId: id } = await f.api.main('codex');
  await f.api.send(id, 'First task', 'p1');
  await waitForRunning(f.api, id);

  const input = {
    conversationId: id,
    clientMessageId: 'p2',
    text: 'Late accepted followup with private context',
    displayText: 'Late accepted followup',
    wake: 'now',
  };
  const sending = f.conversations.deliver(owner, input);
  await f.calls.steerStarted.promise;
  const duplicate = await f.conversations.deliver(owner, input);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.message.steering?.receipt.status, 'unknown');
  assert.equal(f.calls.steers.length, 1);
  f.calls.steerGate.resolve();
  const delivered = await sending;
  assert.equal(duplicate.message.messageId, delivered.message.messageId);
  assert.equal(delivered.message.steering?.receipt?.status, 'unknown');

  const steerCall = f.calls.steers[0];
  const expected = userReference('First task', 'Late accepted followup');
  assert.equal(await f.api.reference(steerCall.nativeSessionId), expected);
  const execution = f.calls.executions[0];
  execution.emit({
    type: 'steer.updated',
    inputId: steerCall.options.inputId,
    attemptId: steerCall.options.attemptId,
    receipt: { status: 'accepted' },
  });
  // Conflicting late event must not overwrite accepted.
  execution.emit({
    type: 'steer.updated',
    inputId: steerCall.options.inputId,
    attemptId: steerCall.options.attemptId,
    receipt: { status: 'not_supported', disposition: 'next-turn', reason: 'late_conflict' },
  });

  f.resolveRun();
  const snap = await waitForTerminal(f.api, id, 1);
  assert.equal(snap.status, 'succeeded');
  assert.equal(f.calls.dispatch, 1);
  const msg = snap.messages.find((m) => m.text === 'Late accepted followup');
  assert.equal(msg?.steering?.receipt?.status, 'accepted');
  assert.equal(await f.api.reference(steerCall.nativeSessionId), expected);
});

test('explicit steer(runId) never enqueues a new turn on late not_supported', async (t) => {
  const f = await createHarnessFixture(t);
  f.calls.receipt = { status: 'unknown' };
  f.calls.steerGate.resolve();

  const { conversationId: id } = await f.api.main('codex');
  await f.api.send(id, 'First task', 'p1');
  const running = await waitForRunning(f.api, id);
  const runId = running.runs[0].runId;

  const steered = await f.conversations.steer(owner, {
    conversationId: id,
    runId,
    clientMessageId: 'explicit-steer-1',
    text: 'Explicit steer only',
  });
  assert.equal(steered.steering?.receipt?.status, 'unknown');

  const steerCall = f.calls.steers[0];
  assert.equal(
    await f.api.reference(steerCall.nativeSessionId),
    userReference('First task', 'Explicit steer only'),
  );
  for (const attemptId of [undefined, 'stale-attempt']) {
    await f.conversations.applySteerReceipt(owner, {
      conversationId: id,
      runId,
      inputId: steerCall.options.inputId,
      attemptId,
      receipt: { status: 'accepted' },
    });
  }
  const stillUnconfirmed = await f.api.get(id);
  assert.equal(
    stillUnconfirmed.messages.find((m) => m.text === 'Explicit steer only')?.steering?.receipt
      ?.status,
    'unknown',
  );

  f.calls.executions[0].emit({
    type: 'steer.updated',
    inputId: steerCall.options.inputId,
    attemptId: steerCall.options.attemptId,
    receipt: { status: 'not_supported', disposition: 'next-turn', reason: 'steer_rejected' },
  });

  f.resolveRun();
  const snap = await waitForTerminal(f.api, id, 1);
  assert.equal(snap.status, 'succeeded');
  assert.equal(f.calls.dispatch, 1);
  const msg = snap.messages.find((m) => m.text === 'Explicit steer only');
  assert.equal(msg?.steering?.receipt?.status, 'not_supported');
});

test('confirmed non-delivery holds wake=next messages and moves only visible input to the next run', async (t) => {
  const f = await createHarnessFixture(t);
  f.calls.receipt = { status: 'unknown' };
  f.calls.steerGate.resolve();
  const { conversationId: id } = await f.api.main('codex');
  await f.api.send(id, 'First task', 'p1');
  await waitForRunning(f.api, id);

  const input = {
    conversationId: id,
    clientMessageId: 'system-follow-up',
    sourceRef: 'fixture:report',
    text: 'Hold the report',
    wake: 'next',
  };
  const delivered = await f.conversations.deliver(owner, input);
  assert.equal(delivered.status, 'steering');
  assert.equal(delivered.message.clientMessageId, undefined);
  await f.conversations.deliver(owner, {
    conversationId: id,
    clientMessageId: 'user-follow-up',
    text: 'Hold my question',
    wake: 'next',
  });
  const nativeId = f.calls.steers[0].nativeSessionId;
  assert.equal(await f.api.reference(nativeId), userReference('First task', 'Hold my question'));
  for (const { options } of f.calls.steers)
    f.calls.executions[0].emit({
      type: 'steer.updated',
      ...options,
      receipt: { status: 'not_supported', disposition: 'next-turn' },
    });
  f.resolveRun();
  await waitForTerminal(f.api, id);
  const duplicate = await f.conversations.deliver(owner, input);
  assert.equal(duplicate.status, 'held');
  assert.equal(duplicate.message.messageId, delivered.message.messageId);
  assert.equal(f.calls.dispatch, 1);
  assert.equal(await f.api.reference(nativeId), userReference('First task'));
  await f.api.send(id, 'Next task', 'p2');
  const next = await waitForRunning(f.api, id);
  assert.equal(
    await f.api.reference(next.nativeSessionId),
    userReference('First task', 'Hold my question', 'Next task'),
  );
  f.resolveRun();
  await waitForTerminal(f.api, id, 2);
});

test('restart recovery: sending recovers to unknown without resend; pending recovers to queued once', async (t) => {
  const dir = await mkdtemp(tmpdir() + '/hh-steer-restart-');
  const f1 = await createHarnessFixture(t, dir);
  const { conversationId: id } = await f1.api.main('codex');
  await f1.api.send(id, 'Initial task', 'p1');
  await waitForRunning(f1.api, id);
  f1.resolveRun();
  const initial = await waitForTerminal(f1.api, id, 1);

  // Seed the committed state at each crash boundary before reopening SQLite.
  const keyFor = (clientMessageId) =>
    createHash('sha256')
      .update(JSON.stringify([id, clientMessageId]))
      .digest('hex');
  // Force the active index scan to encounter the later message first.
  const pendingIds = ['pending-first', 'pending-second'].sort((a, b) =>
    keyFor(b).localeCompare(keyFor(a)),
  );
  const interrupted = [
    { clientMessageId: 'sending-crash', phase: 'sending', wake: 'now' },
    ...pendingIds.map((clientMessageId) => ({ clientMessageId, phase: 'pending', wake: 'now' })),
    { clientMessageId: 'held-crash', phase: 'pending', wake: 'next' },
    { clientMessageId: 'explicit-crash', phase: 'pending' },
  ];
  await f1.storage.transaction(owner, async (tx) => {
    let seq = 997;
    for (const { clientMessageId, phase, wake } of interrupted) {
      const requestKey = keyFor(clientMessageId);
      const inputId = 'msg-' + clientMessageId;
      const runId = initial.runs[0].runId;
      seq++;
      await tx.put('conversation-messages', {
        id: conversationMessageKey(id, seq),
        expectedRevision: null,
        value: {
          messageId: inputId,
          clientMessageId,
          conversationId: id,
          seq,
          role: 'user',
          text: clientMessageId,
          createdAt: new Date().toISOString(),
          steering: { runId, receipt: { status: 'unknown' } },
        },
      });
      await tx.put('conversation-steering', {
        id: requestKey,
        expectedRevision: null,
        value: {
          messageId: inputId,
          principalId: owner.principalId,
          runId,
          phase,
          ...(phase === 'sending' ? { attemptId: 'attempt-crashed' } : {}),
        },
      });
      await tx.put('conversation-steering-active', {
        id: requestKey,
        expectedRevision: null,
        value: { conversationId: id, runId, inputId, seq },
      });
      if (wake)
        await tx.put('conversation-deliveries', {
          id: requestKey,
          expectedRevision: null,
          value: {
            fingerprint: 'fp-' + clientMessageId,
            origin: owner,
            messageId: inputId,
            status: 'steering',
            steer: { wake, clientMessageId },
          },
        });
    }
  });

  // Simulate process exit & restart.
  await f1.closeAll();

  // Phase 2: Boot a fresh service instance on the same SQLite directory.
  const f2 = await createHarnessFixture(t, dir);
  // Release the second SQLite handle before unlinking the directory on Windows.
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  f2.calls.steerGate.resolve();

  await f2.api.get(id);
  for (const [index, clientMessageId] of pendingIds.entries()) {
    for (let n = 0; n < 150 && f2.calls.dispatch <= index; n++)
      await new Promise((r) => setTimeout(r, 15));
    assert.equal(f2.calls.dispatch, index + 1);
    assert.match(f2.calls.inputs[index], new RegExp(clientMessageId));
    assert.doesNotMatch(f2.calls.inputs[index], /sending-crash/);
    f2.resolveRun();
  }
  const snap = await waitForTerminal(f2.api, id, 3);
  const sendingMsg = snap.messages.find((m) => m.text === 'sending-crash');
  assert.equal(sendingMsg?.steering?.receipt?.status, 'unknown');
  assert.equal(
    await f2.api.reference(initial.nativeSessionId),
    userReference('Initial task', 'sending-crash'),
  );
  assert.equal(
    await f2.api.reference(snap.nativeSessionId),
    userReference(...pendingIds, 'held-crash'),
  );
  assert.equal(f2.calls.steers.length, 0);
  assert.equal(f2.calls.dispatch, 2);
  for (const clientMessageId of pendingIds) {
    const pendingMsg = snap.messages.find((m) => m.text === clientMessageId);
    assert.ok(pendingMsg);
    assert.equal(pendingMsg.steering, undefined);
  }
  const held = snap.messages.find((m) => m.text === 'held-crash');
  assert.ok(held);
  assert.equal(held.steering, undefined);
  const explicit = snap.messages.find((m) => m.text === 'explicit-crash');
  assert.equal(explicit?.steering?.receipt?.status, 'not_supported');
  assert.equal(
    (
      await f2.storage.transaction(owner, (tx) =>
        tx.list('conversation-steering-active', { limit: 100 }),
      )
    ).items.length,
    0,
  );
});
