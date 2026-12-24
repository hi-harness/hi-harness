import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import {
  createOutputService,
  builtinOutputDeclarations,
  projectAttention,
} from '../../packages/notifications/dist/index.js';

import { createOutputToolService } from '../../packages/tools/dist/index.js';

const context = {
  scope: { tenantId: 'test', accountId: 'alice', agentId: 'pa' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};
const origin = {
  conversationId: 'main',
  runId: 'run',
  trigger: { kind: 'event', sourceId: 'e', summary: 'event' },
};
const input = (text = 'A material change') => ({
  content: { type: 'text', text },
  itemRef: { type: 'task', id: 't1' },
});
async function settled(service, id) {
  for (let i = 0; i < 200 && !service.isIdle(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(service.isIdle(), true);
  return service.get(context, id);
}
async function fixture(t) {
  const directory = await mkdtemp(tmpdir() + '/hh-output-');
  const storage = await openSqliteStorage({ dataRoot: directory });
  const state = {
    time: new Date(2026, 10, 23, 12),
    valid: true,
    revision: 1,
    decision: 'now',
    delivered: [],
    feedback: [],
    errors: [],
    scheduled: new Map(),
    reviews: 0,
  };
  const deps = {
    independentActions: async () => true,
    storage,
    now: () => state.time,
    messages: async () => [],
    resolve: async (_ctx, _input, source) => ({
      direct: source.trigger.kind === 'human',
      valid: state.valid,
      evidence: { revision: state.revision },
    }),
    review: async () => {
      state.reviews++;
      return { decision: state.decision, reason: 'material_change' };
    },
    feedback: async (_ctx, _source, result) => {
      state.feedback.push(result);
    },
    describe: async () => ({ title: 'Main' }),
    changed: async () => {},
    schedule: (_ctx, key, at, callback) => state.scheduled.set(key, { at, callback }),
    cancel: (_ctx, key) => state.scheduled.delete(key),
    onError: (error) => state.errors.push(error),
  };
  const services = [];
  const create = () => {
    const service = createOutputService(deps);
    services.push(service);
    for (const declaration of builtinOutputDeclarations)
      service.register({
        declaration,
        authorize: async () => true,
        deliver: async (_ctx, value, call) => {
          state.delivered.push({ value, call });
          return { state: 'written', messageId: 'message-' + call.deliveryId };
        },
      });
    return service;
  };
  t.after(async () => {
    for (const s of services) await s.close();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const service = create();
  const request = (text, callId = 'call', source = origin) =>
    service.request(context, input(text), { origin: source, callId });
  return { state, deps, service, create, request, storage };
}

test('desktop previews preserve complete emoji and leave the full conversation text intact', async (t) => {
  for (const size of [158, 159, 160]) {
    const f = await fixture(t);
    const prefix = '字'.repeat(size);
    const text = prefix + '😀more';
    const expected = size === 158 ? prefix + '😀' : prefix;
    const r = await settled(f.service, (await f.request(text)).requestId);
    assert.equal(r.expression.conversation, text);
    assert.equal(r.expression.preview, expected);
    const snapshot = await f.service.attention(context, { items: [] });
    assert.equal(snapshot.items[0].summary, expected);
    const claim = await f.service.claim(context, r.requestId, 'companion_bubble');
    assert.equal(claim.preview, expected);
  }
});

test('legacy desktop previews cut through an emoji are safe in both attention and claim', async (t) => {
  const f = await fixture(t);
  const prefix = 'a'.repeat(159);
  const text = prefix + '😀';
  const r = await settled(f.service, (await f.request(text)).requestId);
  await f.storage.transaction(context, async (tx) => {
    const row = await tx.get('output-requests', r.requestId);
    row.value.expression.preview = text.slice(0, 160);
    await tx.put('output-requests', {
      id: r.requestId,
      expectedRevision: row.revision,
      value: row.value,
    });
  });
  assert.equal((await f.service.get(context, r.requestId)).expression.preview, prefix);
  f.deps.describe = async () => ({ title: 'Side\ud83d', purpose: 'history' });
  const snapshot = await f.service.attention(context, { items: [] });
  assert.equal(snapshot.items[0].summary, prefix);
  assert.equal(snapshot.items[0].title, 'Side');
  assert.equal(snapshot.items[0].sourceLabel, 'Side');
  assert.equal(snapshot.items[0].presentation.conversationTitle, 'Side');
  const claim = await f.service.claim(context, r.requestId, 'desktop_notification');
  assert.equal(claim.preview, prefix);
  assert.equal((await f.service.get(context, r.requestId)).expression.conversation, text);
});

test('desktop claim is exclusive across clients and channels; accepted never downgrades to failed', async (t) => {
  const f = await fixture(t);
  const r = await settled(f.service, (await f.request()).requestId);
  const claims = await Promise.all(
    ['companion_bubble', 'desktop_notification'].map((c) =>
      f.service.claim(context, r.requestId, c),
    ),
  );
  const [delivery] = claims.filter((x) => x.deliveryId);
  assert.equal(claims.filter((x) => x.deliveryId).length, 1);
  assert.equal(
    (await f.service.get(context, r.requestId)).deliveries.at(-1).state,
    'unknown_outcome',
  );
  await f.service.receipt(context, r.requestId, delivery.deliveryId, 'accepted');
  await f.service.receipt(context, r.requestId, delivery.deliveryId, 'failed');
  assert.equal((await f.service.get(context, r.requestId)).deliveries.at(-1).state, 'accepted');
  await f.service.close();
  const restarted = f.create();
  await restarted.resume(context);
  assert.deepEqual(await restarted.claim(context, r.requestId, 'desktop_notification'), {});
});

const message = (text, id = text) => ({
  conversationId: 'main',
  messageId: id,
  text,
  role: 'user',
  createdAt: '2026-11-23T02:00:00.000Z',
});

test('mention recheck confirms a live reply without an HH message and fails open on incomplete evidence', async (t) => {
  const { createUnifiedOutput } = await import(
    '../../apps/runtime-service/dist/bootstrap/conversations/unified-output.js'
  );
  const f = await fixture(t);
  const event = {
    request_id: 'source-1',
    body: 'group mention',
    timestamp: f.state.time.toISOString(),
    client: { app: 'test.im', os: 'service', detail: { mention_message_ids: ['ask'] } },
  };
  await f.storage.transaction(
    context,
    async (tx) => {
      await tx.put('events', {
        id: 'original',
        expectedRevision: null,
        value: { received: { event } },
      });
      await tx.put('event_deliveries', {
        id: origin.trigger.sourceId,
        expectedRevision: null,
        value: { batch: { events: [{ event, decision_result: { tag: 'do' } }] } },
      });
    },
    { stream: 'events' },
  );
  const writes = [];
  const reads = [];
  let answerId = 'reply';
  let mode = 'answered';
  let initial = 'now';
  const evidence = {
    question: { id: 'ask', text: 'When?', sender: 'boss' },
    subsequent: [
      { id: 'reply', text: 'At three.', sender: 'alice', self: true, replyTo: 'ask' },
      { id: 'other', text: 'Done', sender: 'bob', self: false },
    ],
  };
  const outputs = createUnifiedOutput({
    storage: f.storage,
    scheduler: () => undefined,
    conversations: {
      main: async () => ({ runtimeProfileId: 'test', runtimeModel: { id: 'reviewer' } }),
      get: async () => ({ purpose: 'main' }),
      outputMessages: async () => [],
      notifyRunUpdated: async () => {},
      deliver: async () => {},
      appendExternalMessage: async (_ctx, row) => {
        writes.push(row);
        return { messageId: 'msg-' + writes.length };
      },
    },
    runtimes: {
      nativeInferenceModels: async () => [],
      complete: async (_ctx, _profile, call) => {
        if (call.prompt.includes('"independent"'))
          return JSON.stringify({ independent: mode !== 'dependent' });
        if (!call.prompt.includes('"answerId"'))
          return JSON.stringify({ decision: initial, reason: 'original_review' });
        if (mode === 'invalid-model') return '{}';
        if (mode === 'recalled') mode = 'missing';
        return JSON.stringify({ answerId });
      },
    },
    readOutputReplies: async (ctx, source, id, signal) => {
      reads.push({ source, id });
      assert.equal(ctx.principalId, context.principalId);
      assert.ok(signal instanceof AbortSignal);
      if (mode === 'error') throw Error('offline');
      if (mode === 'missing') return null;
      return evidence;
    },
  });
  t.after(() => outputs.close());
  await outputs.settings(context, { quietEnabled: false, cooldownMinutes: 0, dailyLimit: 100 });
  const tool = createOutputToolService(outputs);
  assert.ok((await tool.list(context))[0].inputSchema.required.includes('reason'));
  const request = async (id, extra = {}) => {
    const result = await tool.invoke(context, {
      name: 'request_output',
      origin,
      callId: id,
      input: {
        reason: 'mention_needs_reply',
        content: { type: 'text', text: 'Please answer ' + id },
        ...extra,
      },
    });
    assert.equal(result.isError, false);
    return settled(outputs, result.output.requestId);
  };
  const a = await request('default');
  assert.equal(a.status, 'suppressed');
  assert.equal(a.reason, 'source_reply_confirmed');
  assert.equal(a.sourceReplyId, 'reply');
  assert.equal(writes.length, 0);
  assert.equal(reads[0].source.request_id, 'source-1');
  assert.equal(reads[0].id, undefined);
  mode = 'error';
  const pending = await request('explicit', {
    itemRef: { type: 'event', id: 'original' },
    recheck: { method: 'source_message_replies', sourceApp: 'test.im', messageId: 'ask' },
  });
  assert.equal(reads.at(-1).id, 'ask');
  assert.equal(pending.decision, 'now');
  assert.equal(writes.length, 1);
  mode = 'answered';
  assert.deepEqual(await outputs.claim(context, pending.requestId, 'desktop_notification'), {});
  assert.equal(
    (await outputs.get(context, pending.requestId)).deliveries.at(-1).reason,
    'source_reply_confirmed',
  );
  assert.equal(writes.length, 1);
  for (const failure of ['error', 'missing', 'invalid-model', 'recalled']) {
    mode = failure;
    const open = await request('open-' + failure);
    assert.equal(open.decision, 'now');
    assert.ok((await outputs.claim(context, open.requestId, 'desktop_notification')).deliveryId);
  }
  mode = 'answered';
  answerId = 'other';
  assert.equal((await request('wrong-person')).decision, 'now');
  mode = 'error';
  initial = 'inapp';
  assert.equal((await request('quiet')).decision, 'inapp');
  initial = 'suppress';
  const before = reads.length;
  assert.equal((await request('already-suppressed')).status, 'suppressed');
  assert.equal(reads.length, before);
  initial = 'now';
  mode = 'answered';
  answerId = 'reply';
  const actions = [
    {
      id: 'time',
      action: 'answer',
      text: 'Please confirm when you can deliver.',
      recheck: { method: 'source_message_replies', sourceApp: 'test.im', messageId: 'ask' },
    },
    { id: 'link', action: 'deliver', text: 'Evaluation access: https://example.test/evaluation' },
  ];
  const content = { type: 'text', text: actions.map((a) => a.text).join('\n\n') };
  const partial = await request('runtime-action', { actions, content });
  assert.equal(partial.expression.conversation, actions[1].text);
  assert.equal(writes.at(-1).text, actions[1].text);
  mode = 'dependent';
  const dependent = [actions[0], { ...actions[1], text: 'Use the link above.' }];
  const entire = { type: 'text', text: dependent.map((a) => a.text).join('\n\n') };
  assert.equal(
    (await request('runtime-dependent', { actions: dependent, content: entire })).expression
      .conversation,
    entire.text,
  );
});

test('reply in the source during cooldown suppresses a deferred reminder after restart', async (t) => {
  const f = await fixture(t);
  await settled(f.service, (await f.request('First', 'initial')).requestId);
  f.deps.answeredMention = async () => null;
  const next = await settled(
    f.service,
    (
      await f.service.request(
        context,
        { ...input('Please reply'), reason: 'mention_needs_reply' },
        { origin, callId: 'delayed' },
      )
    ).requestId,
  );
  assert.equal(next.status, 'deferred');
  await f.service.close();
  f.deps.answeredMention = async () => 'source-answer';
  const restarted = f.create();
  await restarted.resume(context);
  const [job] = f.state.scheduled.values();
  f.state.time = new Date(job.at);
  await job.callback();
  const result = await restarted.get(context, next.requestId);
  assert.equal(result.reason, 'source_reply_confirmed');
  assert.equal(result.sourceReplyId, 'source-answer');
  assert.equal(f.state.delivered.length, 1);
});

test('an unresponsive source cannot hold up an eligible mention or its desktop claim', async (t) => {
  const f = await fixture(t);
  const timeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) =>
    timeout(fn, ms === 8000 ? 15 : ms, ...args),
  );
  // A source that ignores cancellation still cannot block the delivery decision.
  const signals = [];
  f.deps.answeredMention = (_ctx, _input, _origin, signal) => {
    signals.push(signal);
    return new Promise(() => {});
  };
  const pending = await settled(
    f.service,
    (
      await f.service.request(
        context,
        { ...input(), reason: 'mention_needs_reply' },
        { origin, callId: 'timeout' },
      )
    ).requestId,
  );
  assert.equal(pending.decision, 'now');
  assert.ok((await f.service.claim(context, pending.requestId, 'desktop_notification')).deliveryId);
  assert.equal(signals.length, 2);
  assert.ok(signals.every((s) => s.aborted));
});

function projectedSpeech(runId, messageId, time) {
  return projectAttention({
    cursor: '2',
    conversations: [{ conversationId: 'main', title: 'Main', purpose: 'main' }],
    messages: [
      {
        messageId,
        conversationId: 'main',
        role: 'system',
        text: 'meeting link',
        sourceRef: 'speak:main:' + runId,
      },
    ],
    turns: [
      {
        turnId: 't',
        conversationId: 'main',
        runId,
        state: 'succeeded',
        updatedAt: time.toISOString(),
      },
    ],
    runtimeRuns: [{ run: { runId, status: 'succeeded', trigger: origin.trigger }, events: [] }],
  });
}

test('a conversation copy outside the 100 recent desktop offers stays managed', async (t) => {
  const f = await fixture(t);
  const r = await settled(f.service, (await f.request('meeting link')).requestId);
  const snapshot = projectedSpeech(origin.runId, r.deliveries[0].messageId, f.state.time);
  await f.storage.transaction(context, async (tx) => {
    const { value } = await tx.get('output-requests', r.requestId);
    for (let i = 1; i <= 100; i++) {
      const id = 'new-' + i;
      await tx.put('output-requests', {
        id,
        expectedRevision: null,
        value: {
          ...value,
          requestId: id,
          createdAt: new Date(+f.state.time + i).toISOString(),
          origin: { ...origin, runId: id },
          deliveries: [{ ...r.deliveries[0], messageId: id }],
        },
      });
    }
  });
  const { items } = await f.service.attention(context, snapshot);
  assert.equal(items.length, 100);
  assert.ok(items.every((item) => item.outputRequestId && item.runId !== origin.runId));
});

test('unwritten candidates cannot evict a silent conversation copy from the attention window', async (t) => {
  const f = await fixture(t);
  await f.service.settings(context, { dailyLimit: 5, cooldownMinutes: 5 });
  await settled(f.service, (await f.request('first')).requestId);
  const runId = 'saved';
  const { requestId } = await f.service.request(
    context,
    { ...input('saved'), latestUsefulAt: new Date(+f.state.time + 600_000).toISOString() },
    { origin: { ...origin, runId }, callId: 'saved' },
  );
  const saved = await settled(f.service, requestId);
  const messageId = saved.deliveries[0].messageId;
  const projected = projectedSpeech(runId, messageId, f.state.time);
  for (let i = 0; i < 100; i++) {
    f.state.time = new Date(+f.state.time + 1);
    const queued = await f.request('waiting ' + i, 'pending-' + i, {
      ...origin,
      runId: 'pending-' + i,
    });
    assert.deepEqual((await settled(f.service, queued.requestId)).deliveries, []);
  }
  assert.equal(f.state.delivered.length, 2);
  for (const snapshot of [projected, { items: [] }]) {
    const { items } = await f.service.attention(context, snapshot);
    const matches = items.filter((item) => item.messageId === messageId);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].key, 'output:' + requestId);
    assert.deepEqual(matches[0].outputChannels, []);
    assert.equal(matches[0].systemNotification, false);
  }
});

for (const outcome of ['written', 'cancelled', 'expired']) {
  test('cooldown keeps replies unread across restart and ' + outcome, async (t) => {
    const f = await fixture(t);
    await f.service.settings(context, { dailyLimit: 5, cooldownMinutes: 5 });
    await settled(f.service, (await f.request('first')).requestId);
    const runId = outcome === 'cancelled' ? origin.runId : 'second';
    const goalId = outcome === 'expired' ? 'goal' : undefined;
    f.deps.describe = async () => ({ title: 'Thread', purpose: 'main', goalId });
    const { requestId } = await f.service.request(
      context,
      {
        ...input('meeting link'),
        latestUsefulAt: new Date(+f.state.time + 600_000).toISOString(),
      },
      { origin: { ...origin, runId }, callId: 'later' },
    );
    const deferred = await settled(f.service, requestId);
    assert.equal(deferred.status, 'deferred');
    assert.equal(deferred.deferReason, 'cooldown');
    const messageId = deferred.deliveries[0].messageId;
    assert.ok(messageId);
    const snapshot = projectedSpeech(runId, messageId, f.state.time);
    const [copy] = snapshot.items;
    assert.equal(copy.messageId, messageId);
    const legacy = { ...copy, key: 'result:old', runId: 'old', messageId: 'old' };
    const approval = { key: 'approval:second:a', kind: 'approval', runId, requiresAction: true };
    snapshot.items.push(legacy, approval);
    const projected = async (service) => {
      const { items } = await service.attention(context, snapshot);
      assert.ok(items.some((x) => x.key === legacy.key));
      assert.ok(items.some((x) => x.key === approval.key));
      return items.filter((x) => x.messageId === messageId);
    };
    assert.deepEqual(await f.service.claim(context, requestId, 'companion_bubble'), {});
    if (runId !== origin.runId) {
      const other = { ...copy, key: 'result:other', messageId: 'other' };
      const { items } = await f.service.attention(context, { items: [other] });
      assert.ok(items.some((x) => x.key === other.key));
    }
    const [silent] = await projected(f.service);
    assert.equal(silent.key, 'output:' + requestId);
    assert.equal(silent.outputRequestId, requestId);
    assert.equal(silent.goalId, goalId);
    assert.equal(silent.conversationId, 'main');
    assert.equal(silent.systemNotification, false);
    assert.deepEqual(silent.outputChannels, []);
    assert.notEqual(silent.seen, true);
    assert.deepEqual(await projected(f.service), [silent]);
    // A checkpoint may no longer include the original conversation copy.
    const withoutCopy = await f.service.attention(context, { items: [] });
    assert.deepEqual(
      withoutCopy.items.filter((x) => x.messageId === messageId),
      [silent],
    );
    await f.service.close();
    f.state.time = new Date(+f.state.time + 60_000);
    const cooling = f.create();
    await cooling.resume(context);
    assert.equal((await settled(cooling, requestId)).status, 'deferred');
    assert.deepEqual(await projected(cooling), [silent]);
    assert.deepEqual(await cooling.claim(context, requestId, 'desktop_notification'), {});
    await cooling.close();
    f.state.valid = outcome !== 'cancelled';
    f.state.time = new Date(+f.state.time + (outcome === 'expired' ? 541_000 : 241_000));
    const restarted = f.create();
    await restarted.resume(context);
    const recovered = await settled(restarted, requestId);
    assert.equal(recovered.status, 'written');
    assert.equal(f.state.delivered.length, 2);
    const results = await projected(restarted);
    assert.deepEqual(
      results.map((x) => x.outputRequestId),
      [requestId],
    );
    assert.equal(results[0].key, silent.key);
    assert.equal(results[0].goalId, goalId);
    if (outcome === 'written') {
      assert.ok(results[0].outputChannels.includes('companion_bubble'));
      assert.ok((await restarted.claim(context, requestId, 'companion_bubble')).deliveryId);
    } else {
      const desktop = recovered.deliveries.find((d) => d.channelId === 'desktop');
      assert.equal(desktop.state, 'suppressed');
      assert.equal(desktop.reason, outcome === 'expired' ? 'expired' : 'item_changed');
      assert.deepEqual(results[0].outputChannels, []);
      assert.equal(results[0].systemNotification, false);
    }
    assert.deepEqual(await restarted.claim(context, requestId, 'companion_bubble'), {});
  });
}

test('action windows reserve default cooldown early but honor an explicit interval and never write a second conversation copy', async (t) => {
  const f = await fixture(t);
  await f.service.settings(context, { dailyLimit: 5 });
  await settled(f.service, (await f.request('first')).requestId);
  const resolve = f.deps.resolve;
  let deadline = new Date(+f.state.time + 60_000).toISOString();
  f.deps.resolve = async (...args) => ({ ...(await resolve(...args)), deadline });
  const urgent = await settled(f.service, (await f.request('check in now', 'urgent')).requestId);
  assert.equal(urgent.status, 'written');
  assert.ok((await f.service.claim(context, urgent.requestId, 'companion_bubble')).deliveryId);
  await f.service.settings(context, { cooldownMinutes: 5 });
  deadline = new Date(+f.state.time + 600_000).toISOString();
  const deferred = await settled(f.service, (await f.request('meeting link', 'later')).requestId);
  assert.equal(deferred.status, 'deferred');
  assert.equal(deferred.deliveries[0].state, 'written');
  assert.equal(deferred.deferReason, 'cooldown');
  assert.deepEqual(await f.service.claim(context, deferred.requestId, 'companion_bubble'), {});
  await f.service.close();
  f.state.time = new Date(+f.state.time + 301_000);
  const restarted = f.create();
  await restarted.resume(context);
  const awake = await settled(restarted, deferred.requestId);
  assert.equal(awake.status, 'written');
  assert.equal(awake.plannedWakeAt, deferred.nextReviewAt);
  assert.equal(awake.lastWakeAt, f.state.time.toISOString());
  assert.equal(f.state.delivered.length, 3);
  assert.ok(
    (await restarted.claim(context, deferred.requestId, 'desktop_notification')).deliveryId,
  );
});

for (const { label, timezone, now, endHour, endMinute, expected, claim = false } of [
  {
    label: 'the first occurrence of a repeated hour',
    timezone: 'America/New_York',
    now: '2026-11-01T05:30:00Z',
    endHour: 1,
    endMinute: 45,
    expected: '2026-11-01T05:45:00.000Z',
  },
  {
    label: 'the second occurrence of a repeated hour',
    timezone: 'America/New_York',
    now: '2026-11-01T06:30:00Z',
    endHour: 1,
    endMinute: 45,
    expected: '2026-11-01T06:45:00.000Z',
  },
  {
    label: 'a desktop claim in the second occurrence of a repeated hour',
    timezone: 'America/New_York',
    now: '2026-11-01T06:30:00Z',
    endHour: 1,
    endMinute: 45,
    expected: '2026-11-01T06:45:00.000Z',
    claim: true,
  },
  {
    label: 'a repeated half hour',
    timezone: 'Australia/Lord_Howe',
    now: '2026-04-04T15:10:00Z',
    endHour: 1,
    endMinute: 45,
    expected: '2026-04-04T15:15:00.000Z',
  },
  {
    label: 'an ordinary overnight quiet period',
    timezone: 'America/New_York',
    now: '2026-11-02T04:30:00Z',
    endHour: 1,
    endMinute: 45,
    expected: '2026-11-02T06:45:00.000Z',
  },
  {
    label: 'an end time in a spring-forward gap',
    timezone: 'America/New_York',
    now: '2026-03-08T06:30:00Z',
    endHour: 2,
    endMinute: 30,
    expected: '2026-03-08T07:30:00.000Z',
  },
]) {
  test(`quiet hours recover at their local end during ${label}`, async (t) => {
    const previousTimezone = process.env.TZ;
    process.env.TZ = timezone;
    t.after(() => {
      if (previousTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimezone;
    });
    const f = await fixture(t);
    f.state.time = new Date(now);
    await f.service.settings(context, {
      quietEnabled: !claim,
      quietStart: 22,
      quietStartMinute: 0,
      quietEnd: endHour,
      quietEndMinute: endMinute,
      cooldownMinutes: 0,
    });
    let deferred = await settled(f.service, (await f.request()).requestId);
    const offer = async (service) => (await service.attention(context, { items: [] })).items[0];
    const first = await offer(f.service);
    if (claim) {
      assert.equal(deferred.status, 'written');
      assert.ok(first.outputChannels.includes('desktop_notification'));
      await f.service.settings(context, { quietEnabled: true });
      assert.deepEqual(
        await f.service.claim(context, deferred.requestId, 'desktop_notification'),
        {},
      );
      deferred = await f.service.get(context, deferred.requestId);
      const silent = await offer(f.service);
      assert.equal(silent.key, first.key);
      assert.deepEqual(silent.outputChannels, []);
    }
    assert.equal(deferred.status, 'deferred');
    assert.equal(deferred.deferReason, 'quiet_hours');
    assert.equal(deferred.nextReviewAt, expected);
    assert.deepEqual(
      await f.service.claim(context, deferred.requestId, 'desktop_notification'),
      {},
    );

    await f.service.close();
    f.state.time = new Date(expected);
    const restarted = f.create();
    await restarted.resume(context);
    const awake = await settled(restarted, deferred.requestId);
    assert.equal(awake.status, 'written');
    assert.equal(f.state.delivered.length, 1, 'recovery must not duplicate the conversation copy');
    if (claim) {
      const retry = await offer(restarted);
      assert.equal(retry.key, first.key);
      assert.equal(retry.messageId, first.messageId);
      assert.notEqual(retry.outputOffer, first.outputOffer);
      assert.equal((await offer(restarted)).outputOffer, retry.outputOffer);
      assert.ok(retry.outputChannels.includes('desktop_notification'));
    }
    assert.ok(
      (await restarted.claim(context, deferred.requestId, 'desktop_notification')).deliveryId,
    );
  });
}

test('source-based urgency is bounded by explicit preferences, quiet hours and daily quota', async (t) => {
  const f = await fixture(t);
  f.deps.verifyCooldownException = async () => true;
  const send = async (id) =>
    settled(
      f.service,
      (await f.service.request(context, { ...input(id), reason: 'update' }, { origin, callId: id }))
        .requestId,
    );
  await send('first');
  assert.equal((await send('pause live release')).status, 'written');
  await f.service.settings(context, { cooldownMinutes: 5 });
  assert.equal((await send('explicit five minutes')).status, 'deferred');
  await f.service.settings(context, { dailyLimit: 0 });
  const constrained = await send('daily limit');
  assert.equal(constrained.status, 'deferred');
  assert.equal(constrained.deliveries[0].state, 'written');
  f.state.time.setHours(23);
  const quiet = await send('quiet');
  assert.deepEqual(await f.service.claim(context, quiet.requestId, 'companion_bubble'), {});
});

test('independent actions use the original wording at write and claim, preserve useful links, and fail open per action', async (t) => {
  const f = await fixture(t);
  let answered = 'package';
  f.deps.answeredMention = async (_ctx, input) => {
    if (input.recheck.messageId === 'offline') throw Error('unavailable');
    return input.recheck.messageId === answered ? 'self-' + answered : null;
  };
  const parts = [
    ['package', 'Confirm packaging time', 'answer'],
    ['access', 'Confirm evaluation access', 'acknowledge'],
    ['offline', 'Confirm owner', 'answer'],
    ['link', 'Join via https://example.test/meeting', 'deliver'],
  ].map(([id, text, action]) => ({
    id,
    text,
    action,
    recheck: { method: 'source_message_replies', sourceApp: 'test.im', messageId: id },
  }));
  const content = { type: 'text', text: parts.map((a) => a.text).join('\n\n') };
  const original = { reason: 'update', content, actions: parts };
  const tool = createOutputToolService(f.service);
  const call = await tool.invoke(context, {
    name: 'request_output',
    origin,
    callId: 'compound',
    input: original,
  });
  assert.equal(call.isError, false);
  const r = await settled(f.service, call.output.requestId);
  assert.deepEqual(r.actionOutcomes, [
    { id: 'package', state: 'answered', replyId: 'self-package' },
  ]);
  assert.equal(
    f.state.delivered[0].value.content.text,
    parts
      .slice(1)
      .map((a) => a.text)
      .join('\n\n'),
  );
  answered = 'access';
  const claim = await f.service.claim(context, r.requestId, 'desktop_notification');
  assert.equal(
    claim.preview,
    parts
      .slice(2)
      .map((a) => a.text)
      .join('\n\n'),
  );
  assert.equal(
    (await f.service.get(context, r.requestId)).expression.conversation,
    r.expression.conversation,
  );
  await f.service.settings(context, { cooldownMinutes: 0 });
  f.deps.independentActions = async () => false;
  const dependentText = parts.map((p, i) =>
    i === 1 ? { ...p, text: 'Use the link in the previous paragraph.' } : p,
  );
  const joined = dependentText.map((a) => a.text).join('\n\n');
  const dependent = await f.service.request(
    context,
    { reason: 'update', actions: dependentText, content: { type: 'text', text: joined } },
    { origin, callId: 'dependent' },
  );
  assert.equal((await settled(f.service, dependent.requestId)).expression.conversation, joined);
  const ambiguous = await f.service.request(
    context,
    { ...original, content: { type: 'text', text: 'Shared heading\n' + content.text } },
    { origin, callId: 'preserve' },
  );
  assert.equal(
    (await settled(f.service, ambiguous.requestId)).expression.conversation,
    'Shared heading\n' + content.text,
  );
});

test('an unsupported duplicate cannot undo now for a later meeting link; concurrent digest cites a successful write', async (t) => {
  const f = await fixture(t);
  let history;
  f.deps.review = async (_ctx, input) => {
    history = input.previous;
    if (!history.length)
      return { decision: 'digest', reason: 'useful', category: 'routine_update' };
    return {
      decision: 'suppress',
      category: 'duplicate',
      reason: 'same fact',
      reference: history[0].messageId,
      quote: 'release ready',
    };
  };
  const send = (id, text) =>
    f.service.request(context, { ...input(text), reason: 'update' }, { origin, callId: id });
  const [one, two] = await Promise.all([
    send('a', 'release ready'),
    send('b', 'release ready again'),
  ]);
  await settled(f.service, two.requestId);
  const rows = await Promise.all([one, two].map((r) => f.service.get(context, r.requestId)));
  const delivered = rows.find((r) => r.status === 'written');
  assert.equal(
    rows.find((r) => r.status === 'suppressed').reviewEvidence.reference,
    delivered.deliveries[0].messageId,
  );
  assert.equal(f.state.delivered.length, 1);
  const link = await settled(
    f.service,
    (await send('c', 'release ready: https://example.test/new')).requestId,
  );
  assert.equal(link.status, 'written');
  f.deps.review = async () => ({ decision: 'now', reason: 'new entrance' });
  const meeting = await settled(f.service, (await send('d', 'joining link')).requestId);
  f.deps.messages = async () => [message('I can talk', 'old')];
  f.deps.review = async () => ({
    decision: 'suppress',
    reason: 'already sent',
    category: 'duplicate',
    reference: 'missing-delivery',
    quote: 'I can talk',
  });
  assert.ok((await f.service.claim(context, meeting.requestId, 'desktop_notification')).deliveryId);
});

test('each deadline expires independently while desktop delivery is deferred', async (t) => {
  const f = await fixture(t);
  await f.service.settings(context, { cooldownMinutes: 5 });
  await settled(f.service, (await f.request('initial')).requestId);
  const actions = [1, 10].map((minutes, i) => ({
    id: String(i),
    text: ['Read review', 'Check in'][i],
    action: 'complete',
    latestUsefulAt: new Date(+f.state.time + minutes * 60_000).toISOString(),
  }));
  const r = await f.service.request(
    context,
    { reason: 'update', actions, content: { type: 'text', text: 'Read review\n\nCheck in' } },
    { origin, callId: 'checks' },
  );
  const waiting = await settled(f.service, r.requestId);
  assert.equal(waiting.nextReviewAt, actions[0].latestUsefulAt);
  for (let i = 0; i < 2; i++) {
    const [, job] = [...f.state.scheduled].find(([k]) => !k.endsWith(':engagement'));
    f.state.time = new Date(job.at);
    await job.callback();
  }
  assert.equal(
    (await f.service.claim(context, r.requestId, 'desktop_notification')).preview,
    'Check in',
  );
  assert.equal(f.state.delivered.length, 2);
});

test('presence recovers overdue desktop work once when the clock callback was missed', async (t) => {
  const f = await fixture(t);
  await settled(f.service, (await f.request('first')).requestId);
  const r = await f.service.request(
    context,
    { ...input('recover'), latestUsefulAt: new Date(+f.state.time + 600_000).toISOString() },
    { origin, callId: 'recover' },
  );
  const pending = await settled(f.service, r.requestId);
  f.state.scheduled.clear();
  f.state.time = new Date(Date.parse(pending.nextReviewAt) + 1000);
  f.service.observePresence(context, {
    deviceId: 'test',
    observedAt: +f.state.time,
    foreground: false,
    active: true,
  });
  let result;
  for (let i = 0; i < 100; i++) {
    result = await f.service.get(context, r.requestId);
    if (result.status === 'written') break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(result.wakeSource, 'presence');
  assert.equal(result.lastPresenceAt, f.state.time.toISOString());
  assert.ok((await f.service.claim(context, r.requestId, 'desktop_notification')).deliveryId);
  assert.equal(f.state.delivered.length, 2);
});

test('runtime checks both live release quotes and independently verifies a cited duplicate', async (t) => {
  const { createUnifiedOutput } = await import(
    '../../apps/runtime-service/dist/bootstrap/conversations/unified-output.js'
  );
  const f = await fixture(t);
  const event = {
    request_id: 'release',
    body: 'release notification',
    timestamp: new Date().toISOString(),
    client: { os: 'service', app: 'test.im', detail: { mention_message_ids: ['source'] } },
  };
  await f.storage.transaction(
    context,
    (t) => t.put('events', { id: 'evt', expectedRevision: null, value: { received: { event } } }),
    { stream: 'events' },
  );
  let quote = 'no such source';
  let attemptDuplicate = false,
    confirm = false,
    previousId;
  const writes = [];
  const service = createUnifiedOutput({
    storage: f.storage,
    conversations: {
      get: async () => ({ purpose: 'main' }),
      main: async () => ({ runtimeProfileId: 'p', runtimeModel: { id: 'm' } }),
      outputMessages: async () => [],
      notifyRunUpdated: async () => {},
      deliver: async () => {},
      appendExternalMessage: async (_ctx, row) => {
        writes.push(row.text);
        return { messageId: 'receipt-' + writes.length };
      },
    },
    scheduler: () => ({ clock: { schedule() {}, cancel() {} } }),
    runtimes: {
      nativeInferenceModels: async () => [],
      complete: async (_ctx, _profile, { prompt }) => {
        if (prompt.includes('"coversEveryAction"'))
          return JSON.stringify({ coversEveryAction: confirm });
        if (prompt.includes('"stateQuote"'))
          return JSON.stringify({
            kind: 'stop_release',
            quote,
            stateQuote: 'Release 17 is running.',
          });
        return JSON.stringify(
          attemptDuplicate
            ? {
                decision: 'suppress',
                category: 'duplicate',
                reference: previousId,
                quote: 'Pause Release 17',
                reason: 'repeat',
              }
            : { decision: 'now', category: 'needs_attention', reason: 'stop active release' },
        );
      },
    },
    readOutputReplies: async () => ({
      question: { id: 'source', sender: 'manager', text: 'Release 17 is running. Pause it now.' },
      subsequent: [],
    }),
  });
  t.after(() => service.close());
  await service.settings(context, { quietEnabled: false });
  const send = async (id, text) =>
    settled(
      service,
      (
        await service.request(
          context,
          {
            itemRef: { type: 'event', id: 'evt' },
            reason: 'update',
            content: { type: 'text', text },
          },
          { origin, callId: id },
        )
      ).requestId,
    );
  const first = await send('first', 'Pause Release 17');
  previousId = first.deliveries[0].messageId;
  assert.equal((await send('invented', 'missing proof')).status, 'deferred');
  quote = 'Pause it now.';
  const live = await send('live', 'Release is active. Pause it now.');
  assert.equal(live.status, 'written');
  assert.ok((await service.claim(context, live.requestId, 'desktop_notification')).deliveryId);
  attemptDuplicate = true;
  const useful = await send('new', 'Pause Release 17 and contact the new owner.');
  assert.equal(useful.status, 'written');
  assert.equal(useful.decision, 'inapp');
  confirm = true;
  const repeat = await send('repeat', 'Pause Release 17 now.');
  assert.equal(repeat.status, 'suppressed');
  assert.equal(repeat.reviewEvidence.reference, previousId);
});

test('a lost conversation receipt is reconciled before expiring the desktop reminder', async (t) => {
  const f = await fixture(t);
  const deadline = new Date(+f.state.time + 60000).toISOString();
  const r = await settled(
    f.service,
    (
      await f.service.request(
        context,
        { ...input('written before crash'), latestUsefulAt: deadline },
        { origin, callId: 'lost' },
      )
    ).requestId,
  );
  const delivered = r.deliveries[0];
  await f.service.close();
  await f.storage.transaction(context, async (tx) => {
    const row = await tx.get('output-requests', r.requestId);
    row.value.status = 'unknown_outcome';
    row.value.deliveries = [
      { channelId: 'conversation', deliveryId: delivered.deliveryId, state: 'unknown_outcome' },
    ];
    await tx.put('output-requests', {
      id: r.requestId,
      expectedRevision: row.revision,
      value: row.value,
    });
  });
  let lookups = 0;
  f.deps.reconcileConversation = async (_ctx, conversationId, id) => {
    assert.equal(conversationId, origin.conversationId);
    assert.equal(id, delivered.deliveryId);
    lookups++;
    return { messageId: delivered.messageId, createdAt: r.writtenAt };
  };
  f.state.time = new Date(Date.parse(deadline) + 1);
  const resumed = f.create();
  const projected = projectedSpeech(origin.runId, delivered.messageId, f.state.time);
  assert.deepEqual((await resumed.attention(context, projected)).items, []);
  await resumed.resume(context);
  const recovered = await settled(resumed, r.requestId);
  assert.equal(lookups, 1);
  const { items } = await resumed.attention(context, projected);
  assert.deepEqual(
    items.map((x) => x.outputRequestId),
    [r.requestId],
  );
  assert.deepEqual(items[0].outputChannels, []);
  assert.equal(f.state.delivered.length, 1);
  assert.equal(recovered.status, 'written');
  assert.equal(recovered.deliveries[0].messageId, delivered.messageId);
  assert.equal(recovered.deliveries[1].reason, 'expired');
});

test('unbound updates from a burst are reviewed separately even with identical wording', async (t) => {
  const f = await fixture(t);
  f.state.decision = 'inapp';
  const body = { reason: 'update', content: { type: 'text', text: 'The owner confirmed.' } };
  const requests = await Promise.all(
    Array.from({ length: 7 }, (_, n) =>
      f.service.request(context, body, { origin, callId: 'unknown-' + n }),
    ),
  );
  await settled(f.service, requests[0].requestId);
  assert.equal(f.state.reviews, 7);
  assert.ok(requests.every((r) => !r.mergedInto));
  const retried = await f.service.request(context, body, { origin, callId: 'unknown-0' });
  assert.equal(retried.requestId, requests[0].requestId);
  assert.equal(f.state.reviews, 7);
});

test('reconcile a real conversation write by its stable key', async (t) => {
  const { createConversationService } = await import('../../packages/conversations/dist/index.js');
  const f = await fixture(t);
  const conversations = createConversationService({
    storage: f.storage,
    runtimeProfileId: 'test',
    authorizeDispatch: async () => {},
  });
  try {
    const { conversationId } = await conversations.main(context);
    const message = await conversations.appendExternalMessage(context, {
      conversationId,
      messageKey: 'original',
      sourceRef: 'output:original',
      text: 'Original',
    });
    assert.deepEqual(await conversations.findExternalMessage(context, conversationId, 'original'), {
      messageId: message.messageId,
      createdAt: message.createdAt,
    });
    assert.equal(await conversations.findExternalMessage(context, conversationId, 'missing'), null);
  } finally {
    await conversations.close();
  }
});

const day = 86_400_000;
function engagementFixture(f) {
  const events = [];
  f.deps.onOutputGate = (_ctx, event) => {
    if (event.phase === 'engagement') events.push(event);
  };
  f.state.decision = 'inapp';
  const windows = () => [...f.state.scheduled].filter(([k]) => k.endsWith(':engagement'));
  const outcomes = () =>
    events.map((e) => [
      e.request_id,
      e.reason_code,
      e.conversation_viewed_at,
      e.conversation_message_at,
    ]);
  const view = (conversationId) =>
    f.service.observePresence(context, {
      deviceId: 'mac',
      observedAt: +f.state.time,
      foreground: true,
      active: true,
      conversationId,
    });
  const later = (ms) => (f.state.time = new Date(+f.state.time + ms));
  async function closeWindows() {
    for (const [, w] of e.windows()) {
      f.state.time = new Date(Math.max(+f.state.time, Date.parse(w.at)));
      await w.callback();
    }
  }
  const e = { events, windows, outcomes, view, later, closeWindows };
  return e;
}

test('a background output records conversation views for a day; direct replies are not observed', async (t) => {
  const f = await fixture(t);
  const e = engagementFixture(f);
  const r = await settled(f.service, (await f.request('Background', 'background')).requestId);
  assert.equal(r.status, 'written');
  assert.equal('engagement' in r, false);
  const human = {
    ...origin,
    runId: 'human',
    trigger: { kind: 'human', sourceId: 'u', summary: 'u' },
  };
  await settled(
    f.service,
    (await f.service.request(context, input('Direct'), { origin: human, callId: 'direct' }))
      .requestId,
  );
  assert.deepEqual(
    e.windows().map(([, w]) => w.at),
    [new Date(Date.parse(r.writtenAt) + day).toISOString()],
  );
  e.later(60_000);
  e.view('other');
  e.later(60_000);
  e.view('main');
  const viewedAt = f.state.time.toISOString();
  e.later(60_000);
  e.view('main');
  await settled(f.service, r.requestId);
  assert.deepEqual(e.outcomes(), []);
  await e.closeWindows();
  assert.deepEqual(e.outcomes(), [[r.requestId, 'conversation_viewed', viewedAt, undefined]]);
  assert.equal(e.events[0].decision, 'inapp');
  assert.equal(e.events[0].written_at, r.writtenAt);
});

test('an unrelated message is conversation activity, never a view or reply of a specific output', async (t) => {
  const f = await fixture(t);
  const e = engagementFixture(f);
  // The user keeps Main open but scrolled up: presence names the conversation, not a message.
  e.view('main');
  const a = await settled(f.service, (await f.request('A', 'a')).requestId);
  e.later(3_600_000);
  e.view('main');
  const b = await settled(f.service, (await f.request('B', 'b')).requestId);
  e.later(60_000);
  const messagedAt = f.state.time.toISOString();
  f.service.observeUserMessage(context, 'elsewhere');
  f.service.observeUserMessage(context, 'main');
  await settled(f.service, b.requestId);
  assert.deepEqual(e.outcomes(), [], 'a message does not end either window');
  await e.closeWindows();
  assert.deepEqual(e.outcomes(), [
    [a.requestId, 'conversation_message', a.writtenAt, messagedAt],
    [b.requestId, 'conversation_message', b.writtenAt, messagedAt],
  ]);
  for (const event of e.events)
    assert.deepEqual(
      Object.keys(event).filter((k) => /seen|repl|engaged|exposure/.test(k)),
      [],
    );
});

test('a restart closes overdue engagement windows and resumes the open ones', async (t) => {
  const f = await fixture(t);
  const e = engagementFixture(f);
  const old = await settled(f.service, (await f.request('Old', 'old')).requestId);
  e.later(23 * 3_600_000);
  const recent = await settled(f.service, (await f.request('Recent', 'recent')).requestId);
  await f.service.close();
  f.state.scheduled.clear();
  e.later(2 * 3_600_000);
  const restarted = f.create();
  await restarted.resume(context);
  assert.deepEqual(e.outcomes(), [
    [old.requestId, 'no_conversation_activity', undefined, undefined],
  ]);
  assert.deepEqual(
    e.windows().map(([, w]) => w.at),
    [new Date(Date.parse(recent.writtenAt) + day).toISOString()],
  );
});

test('a restart closes an expired engagement window beyond the attention cap and resumes every open one', async (t) => {
  const f = await fixture(t);
  const e = engagementFixture(f);
  const old = await settled(f.service, (await f.request('Old', 'old')).requestId);
  e.later(3_600_000);
  const recent = [];
  for (let i = 0; i < 100; i++)
    recent.push(
      await settled(f.service, (await f.request('Recent ' + i, 'recent-' + i)).requestId),
    );
  assert.equal(e.windows().length, 101);
  await f.service.close();
  f.state.scheduled.clear();
  e.later(23.5 * 3_600_000);
  const restarted = f.create();
  await restarted.resume(context);
  assert.deepEqual(e.outcomes(), [
    [old.requestId, 'no_conversation_activity', undefined, undefined],
  ]);
  const expected = new Date(Date.parse(recent[0].writtenAt) + day).toISOString();
  assert.equal(e.windows().length, 100);
  assert.ok(e.windows().every(([, window]) => window.at === expected));
});

test('activity updates an older open engagement window beyond the attention cap', async (t) => {
  const f = await fixture(t);
  const e = engagementFixture(f);
  const old = await settled(f.service, (await f.request('Old', 'old')).requestId);
  e.later(3_600_000);
  for (let i = 0; i < 100; i++)
    await settled(f.service, (await f.request('Recent ' + i, 'recent-' + i)).requestId);
  const viewedAt = f.state.time.toISOString();
  e.view('main');
  await settled(f.service, old.requestId);
  const messagedAt = f.state.time.toISOString();
  f.service.observeUserMessage(context, 'main');
  await settled(f.service, old.requestId);
  await e.closeWindows();
  assert.deepEqual(
    e.outcomes().find(([requestId]) => requestId === old.requestId),
    [old.requestId, 'conversation_message', viewedAt, messagedAt],
  );
});

test('a message scan uses one observation instant across pages and ignores a window delivered after it', async (t) => {
  const f = await fixture(t);
  const e = engagementFixture(f);
  const observedAt = +f.state.time;
  const requestIdFor = (callId) =>
    createHash('sha256')
      .update(JSON.stringify(['alice', 'run', callId]))
      .digest('hex');
  const pages = [];
  for (let i = 0; i < 100; i++)
    pages.push(await settled(f.service, (await f.request('Page ' + i, 'page-' + i)).requestId));
  const cursor = pages
    .map((r) => r.requestId)
    .sort()
    .at(-1);
  let crossedCallId = 'crossed';
  for (let n = 0; requestIdFor(crossedCallId) <= cursor; n++) crossedCallId = 'crossed-' + n;
  f.state.time = new Date(observedAt - day + 30_000);
  const crossed = await settled(f.service, (await f.request('Crossed', crossedCallId)).requestId);
  f.state.time = new Date(observedAt);
  assert.equal(e.windows().length, 101);
  assert.ok(crossed.requestId > cursor);

  const originalTransaction = f.storage.transaction.bind(f.storage);
  let pageTransactions = 0;
  let injected = false;
  let late;
  f.storage.transaction = async (...args) => {
    if (!injected) {
      pageTransactions++;
      if (pageTransactions === 3) {
        injected = true;
        e.later(60_000);
        let lateCallId = 'late';
        for (let n = 0; requestIdFor(lateCallId) <= cursor; n++) lateCallId = 'late-' + n;
        late = await f.request('Late', lateCallId);
        for (let i = 0; i < 400; i++) {
          const row = await originalTransaction(context, (tx) =>
            tx.get('output-requests', late.requestId),
          );
          if (row?.value?.engagement) break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.ok(late.requestId > cursor);
      }
    }
    return originalTransaction(...args);
  };

  f.service.observeUserMessage(context, 'main');
  await settled(f.service, pages[0].requestId);
  assert.equal(injected, true);
  const row = async (id) =>
    (await originalTransaction(context, (tx) => tx.get('output-requests', id))).value;
  const observedIso = new Date(observedAt).toISOString();
  assert.equal((await row(crossed.requestId)).engagement.messagedAt, observedIso);
  assert.equal((await row(late.requestId)).engagement.messagedAt, undefined);

  await e.closeWindows();
  const outcome = (id) => e.outcomes().find(([requestId]) => requestId === id);
  assert.deepEqual(outcome(crossed.requestId), [
    crossed.requestId,
    'conversation_message',
    undefined,
    observedIso,
  ]);
  assert.deepEqual(outcome(late.requestId), [
    late.requestId,
    'no_conversation_activity',
    undefined,
    undefined,
  ]);
});

test('an unavailable scheduler does not hold up delivery; the window closes on the next resume', async (t) => {
  const f = await fixture(t);
  const e = engagementFixture(f);
  f.deps.schedule = (_ctx, key, at, callback) => {
    if (key.endsWith(':engagement')) throw new Error('Output scheduling unavailable');
    f.state.scheduled.set(key, { at, callback });
  };
  const r = await settled(f.service, (await f.request('Background', 'background')).requestId);
  assert.equal(r.status, 'written');
  assert.equal(f.state.feedback.at(-1).status, 'written');
  assert.ok(f.state.errors.some((error) => /scheduling unavailable/.test(error.message)));
  await f.service.close();
  e.later(day);
  await f.create().resume(context);
  assert.deepEqual(e.outcomes(), [[r.requestId, 'no_conversation_activity', undefined, undefined]]);
});
