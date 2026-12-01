import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openSqliteStorage } from '../packages/storage/dist/index.js';
import { createRuntimeConversationService } from '../packages/conversations/dist/index.js';
import { startGateway } from '../packages/gateway/dist/index.js';
import { createChatClient, createGatewayClient } from '../packages/client-sdk/dist/index.js';
import { configureLogging, resetLogging } from '../packages/observability/dist/index.js';

const owner = {
  scope: { tenantId: 'tenant', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'integration',
  traceId: 'integration',
};
const profile = { profileId: 'codex', kind: 'codex', hostId: 'local', defaultPermission: 'auto' };
async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'hh-runtime-integration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function eventually(check, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('integration condition timed out');
}
function fakeRuntimes({ approvals = false, unknown = false } = {}) {
  const approval = Promise.withResolvers();
  const calls = [];
  const sessions = [];
  const adapter = {
    capabilities: async () => ({
      kind: 'codex',
      version: 'fixture',
      supportsResume: false,
      supportsSteer: false,
      supportsInterrupt: true,
      supportsToolBridge: true,
      promptModes: ['append'],
      enforcement: 'cooperative',
    }),
    async createSession(input) {
      sessions.push(input);
      return {
        runtimeSessionId: randomUUID(),
        nativeSessionId: randomUUID(),
        kind: 'codex',
        state: 'ready',
      };
    },
    async send(input) {
      calls.push(input);
      return {
        runId: input.runId,
        attemptId: input.attemptId,
        nativeRunId: randomUUID(),
        nativeSessionId: input.runtimeSessionId,
      };
    },
    async *observe(handle) {
      let sequence = 0;
      const event = (value) => ({
        nativeRunId: handle.nativeRunId,
        sequence: ++sequence,
        ...value,
      });
      yield event({ type: 'started' });
      yield event({ type: 'tool_started', callId: 'tool', name: 'goals_list' });
      if (approvals && calls.length === 1) {
        yield event({
          type: 'approval_required',
          approvalRef: 'approval',
          request: {
            id: 'approval',
            source: 'native',
            scope: 'run',
            continuation: 'same-run',
            kind: 'tool',
            details: {},
          },
        });
        await approval.promise;
        yield event({ type: 'approval_resolved', approvalRef: 'approval', decision: 'allow' });
      }
      yield event({ type: 'tool_completed', callId: 'tool', name: 'goals_list', failed: false });
      yield event({ type: 'text', text: 'checking', mode: 'replace', itemId: 'progress' });
      yield event({ type: 'text', text: 'answer', mode: 'replace', itemId: 'answer' });
      yield event({
        type: 'terminal',
        state: unknown && calls.length === 1 ? 'unknown_outcome' : 'succeeded',
      });
    },
    respondApproval(_handle, id, decision) {
      assert.equal(id, 'approval');
      assert.equal(decision, 'allow');
      approval.resolve();
    },
    reconcile: async () => ({
      state: unknown && calls.length === 1 ? 'unknown_outcome' : 'succeeded',
    }),
    interrupt: async () => {
      approval.resolve();
      return { status: 'accepted' };
    },
    closeSession: async () => {},
  };
  const runtimes = {
    calls,
    sessions,
    approval,
    list: () => [profile],
    historySources: () => runtimes.list(),
    acquire: async () => adapter,
    capabilities: adapter.capabilities,
    release: async () => {},
    close: async () => {},
    definition: async () => ({ systemPrompt: '', version: '2', tools: [] }),
    recordNativeHook: async () => {},
  };
  return runtimes;
}

test('Nest HTTP and WS project one durable queue through Runtime tools, approval and two serial runs', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes({ approvals: true });
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
  });
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0, syncIntervalMs: 10 },
    {
      conversations: bundle.conversations,
      services: { conversations: bundle.chat, runtimes },
      authenticate: async (token) => {
        assert.equal(token, 'test');
        return owner;
      },
      status: { protocolVersion: 1, persistence: 'sqlite', execution: 'external' },
    },
  );
  t.after(async () => {
    runtimes.approval.resolve();
    await gateway.close();
    await bundle.close();
    await storage.close();
  });
  const request = async (path, method = 'GET', body) => {
    const response = await fetch(gateway.url + path, {
      method,
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.ok(response.ok, `HTTP ${response.status} ${path}`);
    return response.json();
  };
  const chat = await request('/v1/chat/conversations/main', 'POST', { profileId: 'codex' });
  const desktopSnapshots = [];
  let desktopGets = 0;
  const sdk = createGatewayClient({ baseUrl: gateway.url, token: 'test' });
  const desktop = createChatClient({
    request: (path, method = 'GET', body) => {
      desktopGets++;
      return request(path, method, body);
    },
    connect: (options) => sdk.connect(options),
  });
  t.after(() => desktop.close());
  desktop.watch(chat.conversationId, {
    onState() {},
    onSnapshot: (snapshot) => desktopSnapshots.push(snapshot),
  });
  await eventually(() => desktopSnapshots.length > 0);
  assert.equal((await request('/v1/conversations/main')).conversationId, chat.conversationId);
  const ws = new WebSocket(gateway.url.replace('http:', 'ws:') + '/v1/sync');
  const messages = [];
  ws.addEventListener('message', (event) => messages.push(JSON.parse(event.data)));
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  t.after(() => ws.close());
  ws.send(JSON.stringify({ type: 'auth', token: 'test' }));
  await eventually(() => messages.some((event) => event.type === 'snapshot'));
  const path = '/v1/conversations/' + chat.conversationId;
  const first = await request(path + '/messages', 'POST', {
    clientMessageId: 'first',
    text: 'one',
  });
  await request('/v1/chat/conversations/' + chat.conversationId + '/messages', 'POST', {
    clientMessageId: 'second',
    text: 'two',
  });
  const repeated = await request(path + '/messages', 'POST', {
    clientMessageId: 'first',
    text: 'one',
  });
  assert.equal(repeated.turn.turnId, first.turn.turnId);
  await eventually(() => desktopSnapshots.at(-1)?.status === 'awaiting_approval');
  assert.ok(desktopSnapshots.at(-1).events.some((row) => row.event.type === 'tool_started'));
  assert.equal(runtimes.calls.length, 1);
  await request('/v1/chat/conversations/' + chat.conversationId + '/approvals', 'POST', {
    approvalId: 'approval',
    decision: 'allow',
  });
  await eventually(async () =>
    (await bundle.conversations.snapshot(owner)).turns.every((turn) => turn.state === 'succeeded'),
  );
  assert.equal(runtimes.calls.length, 2);
  const snapshot = await bundle.conversations.snapshot(owner);
  assert.deepEqual(
    snapshot.messages
      .filter((message) => message.role === 'assistant')
      .map((message) => message.text),
    ['answer', 'answer'],
  );
  const records = snapshot.runtimeRuns.map((detail) => detail.run);
  assert.ok(
    records.every((run) =>
      run.messages.some((m) => m.content.some((c) => c.type === 'tool_result')),
    ),
  );
  const sequences = records.flatMap((run) => run.messages.map((message) => message.seq));
  assert.equal(new Set(sequences).size, sequences.length);
  assert.ok(
    Math.min(...records[1].messages.map((m) => m.seq)) >
      Math.max(...records[0].messages.map((m) => m.seq)),
  );
  await eventually(() =>
    messages.some(
      (event) =>
        event.type === 'change' &&
        event.change.type === 'run.updated' &&
        event.change.runId &&
        snapshot.runtimeRuns.some(
          (detail) => detail.run.runId === event.change.runId && detail.run.status === 'succeeded',
        ),
    ),
  );
  const foreign = { ...owner, scope: { ...owner.scope, agentId: 'other' } };
  assert.equal(await bundle.chat.get(foreign, chat.conversationId), null);
  await eventually(
    () =>
      desktopSnapshots.at(-1)?.runs?.length === 2 &&
      desktopSnapshots.at(-1).runs.every((run) => run.status === 'succeeded'),
  );
  assert.equal(
    desktopSnapshots.at(-1).messages.filter((message) => message.role === 'assistant').length,
    0,
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  const idleGets = desktopGets;
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(desktopGets, idleGets, 'idle desktop does not poll HTTP');
});

test('automatic turns preserve pause reasons and user turns can still run', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes();
  const logs = [];
  configureLogging({
    level: 'info',
    sink(line) {
      if (line.includes('[background-work]'))
        logs.push(JSON.parse(line.slice(line.indexOf('[{') + 1, -1)));
    },
  });
  t.after(resetLogging);
  let admission = { allowed: false, reason: 'storage_upgrade_pending' };
  let rejectedReads = 0;
  let budgetErrors = 0;
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
    async canStartBackground() {
      if (admission === null) {
        rejectedReads++;
        throw new Error('fixture budget unavailable');
      }
      return admission;
    },
    onRuntimeError(_context, { scene }) {
      if (scene === 'conversation.budget') budgetErrors++;
    },
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const { conversationId } = await bundle.chat.main(owner, 'codex');
  const input = {
    conversationId,
    clientMessageId: 'background',
    text: 'automatic task',
    wake: 'now',
    trigger: { kind: 'platform', sourceId: 'fixture', summary: 'scheduled' },
  };
  const original = await bundle.conversations.deliver(owner, input);
  assert.equal(original.status, 'queued');
  assert.equal((await bundle.conversations.deliver(owner, input)).duplicate, true);
  const read = () => bundle.chat.get(owner, conversationId);
  assert.deepEqual((await read()).backgroundPause, { reason: 'storage_upgrade_pending' });
  assert.equal((await read()).backgroundPauseReason, undefined);

  const budget = {
    cycleStart: '2026-11-30T00:00:00.000Z',
    cycleEnd: '2026-12-01T00:00:00.000Z',
    observedAt: '2026-11-30T04:00:00.000Z',
    timezone: 'Asia/Shanghai',
    limit: 10_000_000,
    usedTokens: 10_000_500,
  };
  admission = { allowed: false, reason: 'background_budget_exhausted', budget };
  const paused = await eventually(async () => {
    const chat = await read();
    return chat.backgroundPauseReason === 'background_budget_exhausted' && chat;
  });
  assert.deepEqual(paused.backgroundPause, { reason: admission.reason, budget });

  admission = null;
  await eventually(
    async () => (await read()).backgroundPause?.reason === 'background_budget_unavailable',
  );
  await eventually(() => rejectedReads >= 3);
  assert.equal(budgetErrors, 0);
  const human = await bundle.conversations.send(owner, {
    conversationId,
    clientMessageId: 'human',
    text: 'user task',
  });
  const turns = () => bundle.conversations.snapshot(owner, conversationId).then((s) => s.turns);
  await eventually(
    async () => (await turns()).find((t) => t.turnId === human.turn.turnId)?.state === 'succeeded',
  );
  assert.equal(runtimes.calls.length, 1);
  const pausedCursor = await bundle.conversations.syncCursor(owner);
  admission = { allowed: true };
  await eventually(
    async () =>
      (await turns()).find((t) => t.turnId === original.turn.turnId)?.state === 'succeeded',
  );
  const { changes } = await bundle.conversations.changes(owner, pausedCursor);
  const resumed = changes.find(
    ({ type, turn }) =>
      type === 'turn.updated' && turn.turnId === original.turn.turnId && turn.state === 'queued',
  );
  assert.ok(resumed);
  assert.equal(Object.hasOwn(resumed.turn, 'reason'), false);
  assert.equal(Object.hasOwn(resumed.turn, 'backgroundPause'), false);
  assert.equal((await read()).backgroundPause, undefined);
  assert.equal(runtimes.calls.length, 2);
  const task = { taskType: 'conversation', taskId: original.turn.turnId };
  assert.deepEqual(logs, [
    {
      ...task,
      event: 'background_work.blocked',
      reason: 'storage_upgrade_pending',
    },
    {
      ...task,
      event: 'background_work.blocked',
      reason: 'background_budget_exhausted',
      previousReason: 'storage_upgrade_pending',
      budget,
    },
    {
      ...task,
      event: 'background_work.blocked',
      reason: 'background_budget_unavailable',
      previousReason: 'background_budget_exhausted',
    },
    {
      ...task,
      event: 'background_work.admitted',
      previousReason: 'background_budget_unavailable',
    },
  ]);
});
