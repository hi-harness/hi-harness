import assert from 'node:assert/strict';
import test from 'node:test';
import { createSourceToolService } from '../../packages/tools/dist/index.js';
import { createEventService, eventRevision } from '../../packages/events/dist/index.js';
import { createMemoryService, parseMemoryConfiguration } from '../../packages/memory/dist/index.js';
import { memorySourceFromEvent } from '../../packages/memory/dist/generation.js';
import { createVectorCache, rankPassages } from '../../packages/retrieval/dist/index.js';
import { openMemorySqlite } from '../support/memory-sqlite.mjs';
import { testDirectory } from '../support/test-directory.mjs';

const ctx = {
  scope: { tenantId: 'test', accountId: 'a', agentId: 'pa' },
  principalId: 'a',
  requestId: 'fixture',
  traceId: 'fixture',
};
const other = { ...ctx, scope: { ...ctx.scope, accountId: 'b' }, principalId: 'b' };
const timestamp = '2026-12-20T10:00:00Z';
const event = (request_id, body, extra = {}) => ({
  request_id,
  timestamp,
  client: { os: 'linux', app: 'mail', detail: { connection_id: 'work' } },
  body,
  ...extra,
});
const invoke = (tools, input, context = ctx) =>
  tools.invoke(context, { callId: 'read', name: 'events_search', input });
const word = '付款计划';
const query = { passages: { query: word }, source: { connectionId: 'work' } };
async function fixture(t) {
  const dataRoot = await testDirectory('hh-source-passages-');
  const db = await openMemorySqlite({ dataRoot });
  const events = createEventService({ storage: db });
  const memory = await createMemoryService({
    storage: db.memory,
    config: parseMemoryConfiguration({}, dataRoot, {}),
  });
  t.after(async () => {
    await memory.close();
    await db.close();
  });
  const trace = [];
  const reader = {
    get(context, id) {
      trace.push(['get', id]);
      return events.get(context, id);
    },
    search(context, q) {
      trace.push(['search', q]);
      return events.search(context, q);
    },
  };
  const add = async (input) => {
    const { eventId } = await events.ingest(ctx, input);
    const record = await events.get(ctx, eventId);
    const source = memorySourceFromEvent(record);
    return { eventId, revision: source.eventRevision };
  };
  const save = async (ref, content) =>
    memory.upsert(ctx, {
      memoryId: 'plan',
      operationId: 'plan',
      expectedRevision: null,
      content,
      format: 'text',
      source: { kind: 'event', id: 'event:' + ref.eventId, version: ref.revision },
    });
  const recall = async (q) =>
    (await memory.recall(ctx, { query: q, mode: 'keyword', rerank: false })).items;
  return { db, events, trace, reader, add, save, recall, tools: createSourceToolService(reader) };
}

test('routine Memory recall touches no Events. Verification follows only its original event and checks the exact UTF-16 quote', async (t) => {
  const f = await fixture(t);
  const correction = '等我确认后再汇款。';
  const body = '开会了😀。'.repeat(800) + correction + '周报内容。'.repeat(700);
  const ref = await f.add(event('plan', body, { context: '付款计划不变。' }));
  await f.add(event('unrelated', '付款计划已取消。'));
  await f.save(ref, '付款计划原定周三。');
  const [plan] = await f.recall(word);
  assert.equal(plan.content, '付款计划原定周三。');
  assert.deepEqual(f.trace, []);
  const seen = [];
  const tools = createSourceToolService(f.reader, undefined, () => ({
    async embedQuery() {
      return [1, 0];
    },
    async embedPassages(texts) {
      seen.push(...texts);
      return texts.map((t) => (t.includes(correction) ? [1, 0] : [0, 1]));
    },
  }));
  const original = { eventId: plan.source.id.slice(6), revision: plan.source.version };
  const { output } = await invoke(tools, { passages: { query: word, refs: [original] } });
  assert.deepEqual(f.trace, [
    ['get', ref.eventId],
    ['get', ref.eventId],
  ]);
  assert.equal(seen.includes('付款计划已取消。'), false);
  assert.equal(output.items.length, 1);
  const hit = output.items[0];
  assert.equal(hit.field, 'body');
  assert.equal(hit.start, body.indexOf(correction));
  assert.equal(body.slice(hit.start, hit.end), hit.text);
  const page = await invoke(tools, {
    eventId: hit.eventId,
    page: { revision: hit.revision, field: hit.field, offset: hit.start },
  });
  assert.ok(page.output.items[0].text.startsWith(correction));
});

test('a Memory miss and a stale hit can both lead to scoped search of a waiting correction', async (t) => {
  const f = await fixture(t);
  const old = await f.add(event('original', '付款计划周三执行。'));
  await f.save(old, '付款计划周三执行。');
  const current = await f.add(
    event('update', '付款计划变更，等财务确认。', { timestamp: '2026-12-21T09:00:00Z' }),
  );
  await f.events.ingest(
    other,
    event('private', '付款计划秘密。', { timestamp: '2026-12-21T09:00:00Z' }),
  );
  await f.add(
    event('personal', '付款计划个人。', {
      timestamp: '2026-12-21T09:00:00Z',
      client: { app: 'mail', os: 'linux', detail: { connection_id: 'personal' } },
    }),
  );
  assert.equal((await f.recall('财务确认')).length, 0);
  assert.equal((await f.recall(word)).length, 1);
  assert.deepEqual(f.trace, []);
  const { output } = await invoke(f.tools, { ...query, from: '2026-12-21T00:00:00Z' });
  assert.equal((await f.events.get(ctx, current.eventId)).evaluation, null);
  assert.deepEqual(
    output.items.map((x) => x.eventId),
    [current.eventId],
  );
  assert.equal(output.coverage.collection, 'unknown');
  assert.equal(output.coverage.semantic, 'disabled');
  assert.equal(output.coverage.partial, true);
  assert.equal(f.trace[0][1].query, undefined);
  const otherScope = await invoke(f.tools, { passages: { query: word, refs: [current] } }, other);
  assert.deepEqual(otherScope.output.items, []);
});

test('context is never a body quote, even after identical flattened text moves between fields', async (t) => {
  const f = await fixture(t);
  const ref = await f.add(event('body', '新消息。', { context: '付款计划旧版。' }));
  const request = { query: word, refs: [ref] };
  assert.deepEqual((await invoke(f.tools, { passages: request })).output.items, []);
  const hit = (await invoke(f.tools, { passages: { ...request, field: 'context' } })).output
    .items[0];
  assert.equal(hit.field, 'context');
  assert.equal(hit.text, '付款计划旧版。');
  const original = await f.events.get(ctx, ref.eventId);
  const changed = structuredClone(original);
  changed.received.event.body = memorySourceFromEvent(original).text;
  delete changed.received.event.context;
  assert.notEqual(eventRevision(changed), ref.revision);
  const tools = createSourceToolService({
    async get() {
      return changed;
    },
    search: assert.fail,
  });
  const stale = await invoke(tools, { passages: request });
  assert.deepEqual(stale.output.items, []);
  assert.ok(stale.output.coverage.partial);
  const page = await invoke(tools, { eventId: ref.eventId, page: { revision: ref.revision } });
  assert.equal(page.output.items[0].error, 'source_changed');
});

test('deletion between ranking and re-read hides the quote and never expands scope', async (t) => {
  const f = await fixture(t);
  const ref = await f.add(event('delete', '付款计划内部。'));
  const tools = createSourceToolService(f.reader, undefined, () => ({
    async embedQuery() {
      return [1];
    },
    async embedPassages(texts) {
      await f.db.transaction(ctx, (tx) => tx.delete('events', ref.eventId), { stream: 'events' });
      return texts.map(() => [1]);
    },
  }));
  const request = { passages: { query: word, refs: [ref] } };
  for (const source of [tools, f.tools]) {
    const { output } = await invoke(source, request);
    assert.deepEqual(output.items, []);
    assert.ok(output.coverage.reasons.includes('unavailable_or_changed'));
  }
  assert.deepEqual((await invoke(f.tools, { eventId: ref.eventId, page: {} })).output.items, []);
  assert.ok(f.trace.every(([method]) => method === 'get'));
});

test('unscoped and mixed queries fail before any storage access', async (t) => {
  const f = await fixture(t);
  for (const input of [
    { passages: { query: word } },
    { passages: { query: word }, source: {} },
    { ...query, query: word },
    { ...query, limit: 9 },
    { ...query, passages: { query: word, refs: [{ eventId: 'a', revision: '0'.repeat(64) }] } },
  ]) {
    assert.equal((await invoke(f.tools, input)).isError, true);
  }
  assert.deepEqual(f.trace, []);
});

test('semantic failure does not block keyword matches, literal paging or cursor continuation', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 9; i++) await f.add(event('page' + i, '付款计划' + i));
  const tools = createSourceToolService(f.reader, undefined, () => ({
    async embedQuery() {
      throw Error('offline');
    },
  }));
  const { output } = await invoke(tools, query);
  assert.ok(output.nextCursor);
  assert.ok(output.coverage.reasons.includes('more_events'));
  assert.equal(output.coverage.semantic, 'failed');
  const next = (await invoke(tools, { ...query, cursor: output.nextCursor })).output;
  assert.equal(next.items.length, 1);
  const page = await invoke(tools, { eventId: next.items[0].eventId, page: { find: word } });
  assert.equal(page.output.items[0].match, 0);
});

test('one long event cannot crowd a shorter correction out of the same page', async (t) => {
  const f = await fixture(t);
  const long = await f.add(
    event('long', '😀'.repeat(30000), { timestamp: '2026-12-21T10:00:00Z' }),
  );
  const short = await f.add(event('short', '付款计划临时更改。'));
  const { output } = await invoke(f.tools, query);
  assert.deepEqual(
    output.items.map((x) => x.eventId),
    [short.eventId],
  );
  assert.ok(output.coverage.reasons.includes('budget'));
  const direct = await invoke(f.tools, { eventId: long.eventId, page: { offset: 58000 } });
  assert.equal(direct.output.items[0].text, '😀'.repeat(1000));
});

test('one model shares exact compatible inputs, isolates scopes and retries a failed batch', async () => {
  const cache = createVectorCache(),
    inputs = [];
  const infer = async (texts) => {
    inputs.push(...texts);
    return texts.map((text) => [text.length]);
  };
  const [a, b] = await Promise.all([
    cache.read(ctx, ['one', 'one'], infer),
    cache.read(ctx, ['one'], infer),
  ]);
  assert.deepEqual(a, [[3], [3]]);
  a[0][0] = 0;
  assert.deepEqual(b, [[3]]);
  assert.deepEqual(await cache.read(ctx, ['one'], infer), [[3]]);
  assert.deepEqual(inputs, ['one']);
  await cache.read(other, ['one'], infer);
  await cache.read({ ...ctx, principalId: 'other' }, ['one'], infer);
  await cache.read(ctx, ['title\none'], infer);
  assert.deepEqual(inputs, ['one', 'one', 'one', 'title\none']);
  await assert.rejects(
    cache.read(ctx, ['failed'], async () => {
      throw Error('unavailable');
    }),
  );
  assert.deepEqual(await cache.read(ctx, ['failed'], infer), [[6]]);
  cache.clear();
  await cache.read(ctx, ['one'], infer);
  assert.equal(inputs.length, 6);
});

test('a pending encoder never blocks direct reads, and top-k is not complete evidence', async (t) => {
  const f = await fixture(t);
  const ref = await f.add(event('pending', '等我确认。付款计划有改动。汇款先暂停。'));
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const tools = createSourceToolService(f.reader, undefined, () => ({
    async embedQuery() {
      started.resolve();
      await finish.promise;
      return [1];
    },
    async embedPassages(texts) {
      return texts.map(() => [1]);
    },
  }));
  const pending = invoke(tools, { passages: { query: word, refs: [ref] }, limit: 1 });
  await started.promise;
  try {
    const page = await invoke(tools, { eventId: ref.eventId, page: { find: '汇款' } });
    assert.ok(page.output.items[0].match > 0);
  } finally {
    finish.resolve();
  }
  const { output } = await pending;
  assert.equal(output.items.length, 1);
  assert.ok(output.coverage.partial);
  assert.ok(output.coverage.reasons.includes('more_matches'));
});

function updateEvent(id, minute, body, detail = {}, room = 'A') {
  return event(id, body, {
    timestamp: new Date(Date.parse(timestamp) + minute * 60000).toISOString(),
    client: {
      app: 'mail',
      os: 'linux',
      detail: { connection_id: 'work', source_conversation_id: room, ...detail },
    },
  });
}
const changes = (since, opts = {}) => ({ passages: { since, query: word }, ...opts });

test('since finds a later correction in a numeric conversation after normalizing its ID', async (t) => {
  const f = await fixture(t);
  const task = { task_id: 'payment' };
  const anchor = await f.add(updateEvent('plan', 0, '付款计划已批准。', task, 42));
  const hold = await f.add(updateEvent('hold', 1, '先暂停。', task, 42));
  await f.add(updateEvent('other', 2, '先暂停。', task, 43));
  await f.add(
    updateEvent('other-connection', 3, '先暂停。', { ...task, connection_id: 'personal' }, 42),
  );
  const { output } = await invoke(f.tools, changes(anchor));
  assert.deepEqual(
    output.items.map((x) => [x.eventId, x.conversationId, x.relation]),
    [[hold.eventId, '42', 'task_id']],
  );
});

test('explicit conversation filters match numeric conversation IDs without widening the scope', async (t) => {
  const f = await fixture(t);
  const hit = await f.add(updateEvent('hit', 0, word, {}, 42));
  const text = await f.add(updateEvent('text', 1, word, {}, '42'));
  await f.add(updateEvent('other', 2, word, {}, '042'));
  await f.add(updateEvent('other-connection', 3, word, { connection_id: 'personal' }, 42));
  const source = { app: 'mail', connectionId: 'work', conversationId: '42' };
  const { output } = await invoke(f.tools, { ...query, source });
  assert.deepEqual(output.items.map((x) => x.eventId).sort(), [hit.eventId, text.eventId].sort());
});

test('a later paraphrase survives four literal plan matches without an encoder', async (t) => {
  const f = await fixture(t);
  const anchor = await f.add(
    updateEvent('old', 0, '付款计划已批准。付款计划周三执行。付款计划已通过。付款计划已确认。'),
  );
  const stop = await f.add(updateEvent('update', 1, '先别汇款，等我确认。'));
  for (let i = 0; i < 10; i++)
    await f.add(updateEvent('noise' + i, 2 + i, '付款计划照常。', {}, 'B'));
  const { output } = await invoke(f.tools, changes(anchor));
  assert.deepEqual(
    output.items.map((x) => x.eventId),
    [stop.eventId],
  );
  assert.equal(output.items[0].relation, 'unverified');
  assert.equal(output.items[0].conversationId, 'A');
  assert.ok(output.coverage.reasons.includes('unverified_relation'));
  assert.equal(output.nextCursor, undefined);
  assert.equal(f.trace.find((x) => x[0] === 'search')[1].source.conversationId, 'A');
  const explicit = await invoke(f.tools, {
    ...query,
    source: { connectionId: 'work', app: 'mail', conversationId: 'A' },
  });
  assert.ok(explicit.output.items.every((x) => x.eventId === anchor.eventId));
});

test('a task ID outranks unrelated changes, and a missing identifier stays unverified', async (t) => {
  const f = await fixture(t);
  const anchor = await f.add(
    updateEvent('base', 0, '付款计划。', { task_id: 'a', project_id: 'p' }),
  );
  const stop = await f.add(
    updateEvent('stop', 1, '先暂停。'.repeat(80), { task_id: 'a', project_id: 'p' }),
  );
  await f.add(updateEvent('other', 2, '付款计划照常。', { task_id: 'b', project_id: 'p' }));
  await f.add(updateEvent('conflict', 3, '付款计划照常。', { task_id: 'a', project_id: 'x' }));
  const unclear = await f.add(updateEvent('maybe', 4, '付款计划有变。'));
  const sent = [];
  const tools = createSourceToolService(f.reader, undefined, () => ({
    async embedQuery() {
      return [1];
    },
    async embedPassages(texts) {
      sent.push(...texts);
      return texts.map(() => [1]);
    },
  }));
  const { output } = await invoke(tools, changes(anchor));
  assert.deepEqual(
    output.items.map((x) => [x.eventId, x.relation]),
    [
      [stop.eventId, 'task_id'],
      [unclear.eventId, 'unverified'],
    ],
  );
  assert.ok(sent.includes('先暂停。'));
  assert.ok(!sent.includes('付款计划照常。'));
  assert.equal(
    (await invoke(tools, changes(anchor, { limit: 1 }))).output.items[0].eventId,
    stop.eventId,
  );
});

test('root replies are linked while other threads and mixed batches are not trusted', async (t) => {
  const f = await fixture(t);
  const chat = (messages) => ({ source_conversation: { id: 'A', app: 'mail', messages } });
  const ref = await f.add(updateEvent('old', 0, '付款计划。', chat([{ id: 'origin' }])));
  const reply = await f.add(
    updateEvent('answer', 1, '稍等。', chat([{ id: 'r', rootMessageId: 'origin' }])),
  );
  await f.add(
    updateEvent('unrelated', 2, '付款计划照常。', chat([{ id: 'x', rootMessageId: 'other' }])),
  );
  const mixed = await f.add(
    updateEvent(
      'batch',
      3,
      '付款计划更改。',
      chat([
        { id: 'y', rootMessageId: 'origin' },
        { id: 'z', rootMessageId: 'other' },
      ]),
    ),
  );
  const { output } = await invoke(f.tools, changes(ref));
  assert.deepEqual(
    output.items.map((x) => [x.eventId, x.relation]),
    [
      [reply.eventId, 'reply'],
      [mixed.eventId, 'unverified'],
    ],
  );
});

test('a stale or unscoped anchor never starts a search, and equal timestamps are uncertain', async (t) => {
  const f = await fixture(t);
  const bare = await f.add(event('no-chat', 'old'));
  const ref = await f.add(updateEvent('old', 0, '付款计划。'));
  for (const r of [bare, { ...ref, revision: 'a'.repeat(64) }]) {
    const { output } = await invoke(f.tools, changes(r));
    assert.deepEqual(output.items, []);
    assert.equal(output.coverage.partial, true);
  }
  assert.ok(!f.trace.some((x) => x[0] === 'search'));
  for (const extra of [
    { source: { connectionId: 'work' } },
    { from: timestamp },
    { eventId: 'another' },
  ]) {
    assert.equal((await invoke(f.tools, changes(ref, extra))).isError, true);
  }
  await f.add(updateEvent('tie', 0, '暂停。'));
  const r = await invoke(f.tools, changes(ref));
  assert.ok(r.output.coverage.reasons.includes('ambiguous_time'));
  assert.equal(r.output.items[0].relation, 'unverified');
});

test('an intervening reversal survives deduplication and the last occurrence stays visible', async (t) => {
  const f = await fixture(t);
  const ref = await f.add(event('repeat', '暂停发货。恢复发货。暂停发货。'));
  const { output } = await invoke(f.tools, { passages: { query: '发货', refs: [ref] } });
  const pause = output.items.find((x) => x.text === '暂停发货。');
  assert.equal(pause.start, 10);
  assert.equal(pause.firstStart, 0);
  assert.equal(pause.occurrences, 2);
  assert.ok(output.items.some((x) => x.start === 5));
});

test('short messages return unused passage slots to a long message', async (t) => {
  const f = await fixture(t);
  const refs = [await f.add(event('long', '背景文字'.repeat(850) + '取消订单。'))];
  for (let i = 0; i < 7; i++) refs.push(await f.add(event('short' + i, '已阅。')));
  const { output } = await invoke(f.tools, { passages: { query: '取消订单', refs } });
  assert.ok(output.items.some((x) => x.text.includes('取消订单')));
  assert.ok(!output.coverage.reasons.includes('budget'));
});

test('a human chat can check for changes directly from its compact memory result', async (t) => {
  const f = await fixture(t);
  const old = await f.add(updateEvent('plan', 0, '付款计划已定。'));
  const newer = await f.add(updateEvent('update', 1, '先等一下。', { sender_id: 'alice' }));
  const original = memorySourceFromEvent(await f.events.get(ctx, old.eventId));
  const doc = {
    memoryId: 'plan',
    revision: 1,
    type: 'observation',
    title: word,
    content: word,
    evidence: [{ sourceId: original.sourceId, quote: 'private quote' }],
    sources: [original, { ...original, sourceId: 'event:unused' }],
  };
  const { withMemoryRead } = await import(
    '../../apps/runtime-service/dist/bootstrap/memory/memory-read.js'
  );
  const reader = withMemoryRead(
    {},
    () => ({
      generated: {
        async search() {
          return { items: [doc], total: 1 };
        },
      },
    }),
    {
      async getConversation() {
        return { purpose: 'main', conversationId: 'main' };
      },
    },
  );
  const found = await reader.invoke(ctx, {
    name: 'memory_search_local',
    callId: 'check',
    runId: 'run',
    origin: { conversationId: 'main', trigger: { kind: 'human' } },
    input: { query: word },
  });
  const item = found.output.items[0];
  assert.deepEqual(item.eventRefs, [old]);
  assert.equal(item.eventCoverage, 'unknown');
  assert.ok(!JSON.stringify(item).includes('private quote'));
  assert.deepEqual(f.trace, []);
  const { output } = await invoke(f.tools, changes(item.eventRefs[0]));
  assert.equal(output.items[0].eventId, newer.eventId);
  assert.equal(output.items[0].senderId, 'alice');
});

test('an empty page of other tasks preserves the cursor, owner and original scope', async (t) => {
  const f = await fixture(t);
  const add = (index, task_id) =>
    f.add(
      event('todo' + index, '暂停。', {
        timestamp: new Date(Date.parse(timestamp) + index * 60000).toISOString(),
        client: { app: 'dingtalk.todo', os: 'service', detail: { connection_id: 'work', task_id } },
      }),
    );
  const ref = await add(0, 'one');
  const newer = await add(1, 'one');
  for (let i = 2; i <= 9; i++) await add(i, 'two');
  const first = (await invoke(f.tools, changes(ref))).output;
  assert.deepEqual(first.items, []);
  assert.ok(first.nextCursor);
  const next = changes(ref, { cursor: first.nextCursor });
  const { output } = await invoke(f.tools, next);
  assert.deepEqual(
    output.items.map((x) => x.eventId),
    [newer.eventId],
  );
  assert.equal(output.items[0].relation, 'task_id');
  assert.deepEqual((await invoke(f.tools, next, other)).output.items, []);
});

test('deleting the plan while ranking suppresses even a matching reply', async (t) => {
  const f = await fixture(t);
  const old = await f.add(updateEvent('base', 0, word, { task_id: 'task' }));
  await f.add(updateEvent('later', 1, word.repeat(80), { task_id: 'task' }));
  const tools = createSourceToolService(f.reader, undefined, () => ({
    async embedQuery() {
      return [1];
    },
    async embedPassages(texts) {
      await f.db.transaction(ctx, (tx) => tx.delete('events', old.eventId), { stream: 'events' });
      return texts.map(() => [1]);
    },
  }));
  const { output } = await invoke(tools, changes(old));
  assert.deepEqual(output.items, []);
  assert.ok(output.coverage.reasons.includes('unavailable_or_changed'));
});

test('the first omitted range can be reopened without splitting an emoji', async (t) => {
  const f = await fixture(t);
  const ref = await f.add(event('long', '😀'.repeat(30000)));
  const { output } = await invoke(f.tools, { passages: { query: word, refs: [ref] } });
  const [rest] = output.coverage.truncated;
  assert.equal(rest.eventId, ref.eventId);
  const { eventId, ...page } = rest;
  const read = await invoke(f.tools, { eventId, page });
  assert.ok(read.output.items[0].text.startsWith('😀'));
});

test(
  'a stalled encoder returns keyword results without starting a late passage batch',
  { timeout: 6000 },
  async (t) => {
    const f = await fixture(t);
    const ref = await f.add(event('stall', word));
    const late = Promise.withResolvers();
    let batches = 0;
    const encoder = {
      embedQuery: () => late.promise,
      async embedPassages() {
        batches++;
        return [[1]];
      },
    };
    const tools = createSourceToolService(f.reader, undefined, () => encoder);
    const { output } = await invoke(tools, query);
    assert.equal(output.coverage.semantic, 'timeout');
    assert.ok(output.coverage.reasons.includes('semantic_timeout'));
    assert.equal(output.items[0].eventId, ref.eventId);
    late.resolve([1]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(batches, 0);
    assert.equal((await invoke(tools, query)).output.coverage.semantic, 'available');
  },
);

test('short replies share the text budget without an encoder or losing a reversal', async (t) => {
  const f = await fixture(t);
  const old = await f.add(updateEvent('old', 0, word));
  const reversal = '暂停。继续。暂停。';
  await f.add(updateEvent('first', 1, reversal));
  for (let i = 2; i <= 6; i++) await f.add(updateEvent('short' + i, i, '已阅。'));
  let calls = 0;
  const tools = createSourceToolService(f.reader, undefined, () => ({
    async embedQuery() {
      calls++;
      throw Error();
    },
  }));
  const { output } = await invoke(tools, changes(old));
  assert.equal(output.items.length, 6);
  assert.equal(output.items.at(-1).text, reversal);
  assert.equal(output.coverage.semantic, 'not_needed');
  assert.equal(calls, 0);
  const explicit = (await invoke(tools, changes(old, { limit: 3 }))).output;
  assert.equal(explicit.items.length, 3);
  assert.ok(explicit.coverage.reasons.includes('more_matches'));
  for (let i = 7; i <= 10; i++) await f.add(updateEvent('big' + i, i, 'a'.repeat(250)));
  const large = (await invoke(tools, changes(old))).output;
  assert.equal(large.items.length, 3);
  assert.ok(large.coverage.reasons.includes('more_matches'));
});

test('a menu crossing the window size cannot hide the only relevant change', async (t) => {
  for (const size of [256, 257, 1300]) {
    const f = await fixture(t);
    const old = await f.add(updateEvent('plan', 0, word));
    const hold = await f.add(updateEvent('hold', 1, '付款计划暂停，先别汇款。'));
    await f.add(updateEvent('menu', 2, '食堂菜单。'.padEnd(size, '菜')));
    await f.add(updateEvent('rain', 3, '明天有雨。'));
    const recent = await f.add(updateEvent('news', 4, '明早通知。'));
    for (const limit of [undefined, 3]) {
      const { output } = await invoke(f.tools, changes(old, limit ? { limit } : {}));
      const ids = output.items.map((x) => x.eventId);
      assert.ok(ids.includes(hold.eventId));
      assert.ok(ids.includes(recent.eventId));
      if (limit) {
        assert.equal(ids.length, 3);
        assert.equal(ids[0], hold.eventId);
        assert.ok(output.coverage.reasons.includes('more_matches'));
      }
    }
  }
});

test('a vector-only change and the newest linked reply survive a tight limit', async (t) => {
  const f = await fixture(t);
  const task = { task_id: 'order' };
  const old = await f.add(updateEvent('plan', 0, word, task));
  const go = await f.add(updateEvent('go', 1, '照常转账。', task));
  for (let i = 2; i <= 5; i++) await f.add(updateEvent('other' + i, i, '收到。', task));
  const stop = await f.add(updateEvent('wait', 6, '等等。', task));
  await f.add(updateEvent('chat', 7, word));
  const tools = createSourceToolService(f.reader, undefined, () => ({
    async embedQuery() {
      return [1, 0];
    },
    async embedPassages(texts) {
      return texts.map((x) => (x.includes('转账') ? [1, 0] : [0, 1]));
    },
  }));
  const { output } = await invoke(tools, changes(old, { limit: 2 }));
  assert.deepEqual(
    output.items.map((x) => x.eventId),
    [stop.eventId, go.eventId],
  );
  assert.equal(output.coverage.semantic, 'available');
});

test(
  'two stalled calls must both settle before reusing their encoder',
  { timeout: 6000 },
  async () => {
    const a = Promise.withResolvers(),
      b = Promise.withResolvers();
    let calls = 0;
    const encoder = {
      async embedQuery() {
        calls++;
        return calls === 1 ? a.promise : calls === 2 ? b.promise : [1];
      },
      async embedPassages() {
        return [[1]];
      },
    };
    const run = () => rankPassages(ctx, word, [word], encoder);
    try {
      const results = await Promise.all([run(), run()]);
      assert.deepEqual(
        results.map((x) => x.semantic),
        ['timeout', 'timeout'],
      );
      a.resolve([1]);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal((await run()).semantic, 'timeout');
      assert.equal(calls, 2);
      b.reject(new Error('late rejection'));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal((await run()).semantic, 'available');
      assert.equal(calls, 3);
    } finally {
      a.resolve([1]);
      b.resolve([1]);
    }
  },
);

test('repeated literal matches leave room for a semantic-only change and a recent message', async (t) => {
  const f = await fixture(t);
  const original = await f.add(updateEvent('plan', 0, word));
  const stop = await f.add(updateEvent('hold', 1, '等确认再汇款。'));
  for (let i = 2; i <= 6; i++) await f.add(updateEvent('other' + i, i, word + '见附件。'));
  const latest = await f.add(updateEvent('recent', 7, '请留意。'));
  const tools = createSourceToolService(f.reader, undefined, () => ({
    async embedQuery() {
      return [1, 0];
    },
    async embedPassages(texts) {
      return texts.map((x) => (x.includes('汇款') ? [1, 0] : [0, 1]));
    },
  }));
  const { output } = await invoke(tools, changes(original, { limit: 3 }));
  assert.equal(output.items.length, 3);
  assert.ok(output.items.some((x) => x.text.includes(word)));
  assert.ok(output.items.some((x) => x.eventId === stop.eventId));
  assert.ok(output.items.some((x) => x.eventId === latest.eventId));
  assert.ok(output.items.every((x) => x.relation === 'unverified'));
});
