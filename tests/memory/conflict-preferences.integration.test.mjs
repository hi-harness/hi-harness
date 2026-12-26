import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryService as openStore, parseMemoryConfiguration } from '@hi-harness/memory';
import {
  createMemoryGenerationProjection,
  createMemoryService,
  memoryGenerationPrompt,
} from '@hi-harness/memory/generation';
import { openSqliteStorage } from '@hi-harness/storage-sqlite';
import { testDirectory } from '../support/test-directory.mjs';

const ctx = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
  principalId: 'a',
  requestId: 'r',
  traceId: 'r',
};
const now = '2026-12-07T17:00:00Z';
const retained = 'I need dotted paper.';
const initial = 'I prefer violet ink. ' + retained;
const change = 'I now prefer copper ink.';
const conflict = { target: [{ type: 'conflict', memory_path: 'M1', global: false }] };
const merge = {
  type: 'edit',
  edit_target: 'M1',
  target: [{ type: 'merge', memory_path: 'M1', global: false }],
};

function message(sourceId, text, extra = {}) {
  return {
    sourceId,
    text,
    role: 'user',
    origin: 'session',
    preferenceEligible: true,
    sourceTime: now,
    receivedAt: now,
    timezone: 'UTC',
    ...extra,
  };
}

async function setup(t, options, review) {
  const dataRoot = await testDirectory('hh-fact-update-');
  const storage = await openSqliteStorage({ dataRoot });
  const store = await openStore({
    storage: storage.memory.documents,
    config: parseMemoryConfiguration({}, dataRoot, {}),
  });
  t.after(async () => {
    await store.close();
    await storage.close();
  });
  const requests = [];
  const organizers = [];
  let operations;
  const service = createMemoryService(
    storage,
    {
      model: 'fixture',
      contextWindow: 128_000,
      async generate(_context, request, controls) {
        if (request.outputSchema.type === 'array') {
          organizers.push(memoryGenerationPrompt(request));
          return { output: operations };
        }
        requests.push(request);
        return { output: await review(request, controls) };
      },
    },
    { recallProjection: createMemoryGenerationProjection(storage, store), ...options },
  );
  async function send(messages, overrides = {}, controls) {
    operations = [overrides].flat().map((op) => ({
      type: 'add',
      memory_type: 'user',
      title: 'Stationery',
      description: op.content ?? messages[0].text,
      content: messages[0].text,
      confidence: 0.9,
      global: false,
      target: [],
      occur_date: null,
      valid_to: null,
      update_time: '2026-12-07 17:00:00',
      evidence: messages.map(({ sourceId, text }) => ({ sourceId, quote: text })),
      ...op,
    }));
    return service.generate(
      ctx,
      {
        environment: { now, timezone: 'UTC', user: '', goals: [] },
        events: [],
        sessions: [{ conversationId: 'one', messages }],
      },
      controls,
    );
  }
  const recall = async (query) =>
    (await store.recall(ctx, { query, mode: 'keyword', rerank: false })).items;
  return { service, send, requests, recall, organizers };
}

test('the default organizer applies document-level conflicts without extra model requests', async (t) => {
  const { service, send, requests, recall } = await setup(t);
  await send([message('a', initial)]);
  assert.equal((await recall('dotted')).length, 1);
  await send([message('b', change)], conflict);
  assert.deepEqual(requests, []);
  assert.deepEqual(await service.bySource(ctx, 'a'), []);
  assert.equal((await service.bySource(ctx, 'b'))[0].content, change);
  assert.deepEqual(await recall('dotted'), []);
});

test('turning fact updates off leaves the original edit unchanged', async (t) => {
  const { service, send, requests } = await setup(t, { preserveConflictPreferences: false });
  await send([message('a', initial)]);
  await send([message('b', change)], merge);
  assert.deepEqual(requests, []);
  assert.equal((await service.bySource(ctx, 'a'))[0].content, change);
});

const enabled = { preserveConflictPreferences: true };
const keepPaper = {
  facts: [{ fact: retained, support: retained, sourceId: 'a', quote: retained }],
};
function accept(request) {
  return request.factUpdate.proposal ? { keep: [true] } : keepPaper;
}

test('a reviewed conflict keeps independent facts under the old ID and the new preference separately', async (t) => {
  const { service, send, requests, recall, organizers } = await setup(t, enabled, accept);
  await send([message('a', initial)]);
  const [previous] = await service.bySource(ctx, 'a');
  const input = [
    message('b', change),
    message('c', 'Unrelated private text.', { role: 'assistant', preferenceEligible: false }),
  ];
  const operation = { ...conflict, evidence: [{ sourceId: 'b', quote: change }] };
  await send(input, operation);
  assert.equal((await send(input, operation)).reused, 1);

  const [saved] = await service.bySource(ctx, 'a');
  const [current] = await service.bySource(ctx, 'b');
  assert.equal(saved.memoryId, previous.memoryId);
  assert.equal(saved.confidence, previous.confidence);
  assert.equal(saved.content, retained);
  assert.equal(saved.title, retained);
  assert.equal(saved.description, retained);
  assert.deepEqual(saved.evidence, [{ sourceId: 'a', quote: retained }]);
  assert.deepEqual(saved.sources, previous.sources);
  assert.equal(saved.changes.at(-1).previousContent, initial);
  assert.notEqual(current.memoryId, saved.memoryId);
  assert.equal(current.content, change);
  assert.deepEqual(current.evidence, operation.evidence);
  assert.deepEqual(await service.bySource(ctx, 'c'), []);
  assert.equal((await service.search(ctx, { limit: 10 })).total, 2);
  assert.equal((await recall('dotted'))[0].memoryId, 'generated:' + saved.memoryId);
  assert.equal((await recall('copper'))[0].memoryId, 'generated:' + current.memoryId);
  assert.deepEqual(await recall('violet'), []);

  assert.equal(requests.length, 2);
  const [first, second] = requests;

  assert.deepEqual(first.factUpdate.previous.evidence, previous.evidence);
  assert.deepEqual(first.factUpdate.proposed.evidence, operation.evidence);
  assert(JSON.stringify(first.factUpdate.currentStatements).includes(change));
  assert.deepEqual(second.factUpdate.proposal, keepPaper);
  for (const request of requests) {
    const prompt = memoryGenerationPrompt(request);
    assert(prompt.includes(initial));
    assert(prompt.includes(change));
    assert(!prompt.includes('Unrelated private text.'));
    assert.deepEqual(request.sessions, []);
    assert.deepEqual(request.events, []);
  }

  await send([message('d', 'Which ink and paper should I order?')], []);
  const next = organizers.at(-1);
  assert(next.includes(retained));
  assert(next.includes(change));
  assert(!next.includes('violet'));
});

test('a superseded single preference disappears when the reviewer has no independent facts', async (t) => {
  const { service, send, requests } = await setup(t, enabled, () => ({
    facts: [],
  }));
  await send([message('a', 'I prefer violet ink.')]);
  await send([message('b', change)], conflict);
  assert.equal(requests.length, 1);
  assert.deepEqual(await service.bySource(ctx, 'a'), []);
  assert.equal((await service.bySource(ctx, 'b'))[0].content, change);
});

test('a withdrawal in the batch prevents the reviewer from restoring a withdrawn fact', async (t) => {
  const { service, send, requests, recall } = await setup(t, enabled, accept);
  await send([message('a', initial)]);
  await send([message('b', change), message('c', 'Please forget that I need dotted paper.')], {
    ...conflict,
    evidence: [{ sourceId: 'b', quote: change }],
  });
  assert.deepEqual(requests, []);
  assert.deepEqual(await recall('dotted'), []);
  assert.equal((await service.bySource(ctx, 'b'))[0].content, change);
});

test('stale evidence and multiple conflicting targets do not trigger fact updates', async (t) => {
  const { service, send, requests } = await setup(t, enabled, accept);
  await send([message('a', initial)]);
  await send([message('stale', change, { sourceTime: '2026-12-01T00:00:00Z' })], conflict);
  assert.deepEqual(await service.bySource(ctx, 'stale'), []);
  assert.equal((await service.bySource(ctx, 'a'))[0].content, initial);
  await send([message('b', 'I use red sealing wax.')], { title: 'Wax' });
  const update = 'I now use copper ink and silver sealing wax.';
  await send([message('c', update)], {
    target: ['M1', 'M2'].map((memory_path) => ({ memory_path, type: 'conflict', global: false })),
  });
  assert.deepEqual(requests, []);
  assert.deepEqual(await service.bySource(ctx, 'a'), []);
  assert.deepEqual(await service.bySource(ctx, 'b'), []);
  assert.equal((await service.bySource(ctx, 'c'))[0].content, update);
});

test('cancellation during fact approval leaves both the source index and recall unchanged', async (t) => {
  const controller = new AbortController();
  const { send, service, recall } = await setup(t, enabled, (request, controls) => {
    if (request.factUpdate.proposal && controls.signal === controller.signal) controller.abort();
    return accept(request);
  });
  await send([message('a', initial)]);
  await assert.rejects(send([message('b', change)], conflict, { signal: controller.signal }), {
    name: 'AbortError',
  });
  assert.equal((await service.bySource(ctx, 'a'))[0].content, initial);
  assert.deepEqual(await service.bySource(ctx, 'b'), []);
  assert.equal((await recall('violet')).length, 1);
  assert.deepEqual(await recall('copper'), []);
});

test('a late approval cannot restore a document manually removed during review', async (t) => {
  const { send, service, recall } = await setup(t, enabled, async (request) => {
    if (request.factUpdate.proposal) {
      const [old] = (await service.search(ctx, { limit: 1 })).items;
      await service.remove(ctx, old.memoryId, old.revision);
    }
    return accept(request);
  });
  await send([message('a', initial)]);
  await assert.rejects(send([message('b', change)], conflict), /memory_snapshot_conflict/);
  assert.equal((await service.search(ctx, { limit: 10 })).total, 0);
  assert.deepEqual(await recall('dotted'), []);
  assert.deepEqual(await recall('copper'), []);
});

test('enabled review leaves ordinary edits unchanged', async (t) => {
  const { send, requests, service } = await setup(t, enabled, accept);
  await send([message('a', initial)]);
  await send([message('b', change)], merge);
  assert.deepEqual(requests, []);
  assert.equal((await service.bySource(ctx, 'a'))[0].content, change);
});

for (const [name, patch] of [
  ['missing quote', { quote: 'nonexistent' }],
  ['missing support', { support: 'invented' }],
  ['overbroad quote', { quote: initial }],
  ['wrong source', { sourceId: 'b' }],
  ['managed marker', { fact: '<!-- hh-memory:end -->' }],
  ['duplicate replacement', { fact: change }],
  ['no votes', {}],
  ['model exception', null],
]) {
  test('original replacement survives ' + name, async (t) => {
    const { send, service } = await setup(t, enabled, (r) => {
      if (!patch) throw Error('unavailable');
      return r.factUpdate.proposal
        ? { keep: name === 'no votes' ? [] : [true] }
        : { facts: [{ ...keepPaper.facts[0], ...patch }] };
    });
    await send([message('a', initial)]);
    await send([message('b', change)], conflict);
    assert.deepEqual(await service.bySource(ctx, 'a'), []);
    assert.equal((await service.bySource(ctx, 'b'))[0].content, change);
  });
}

test('a newer stored correction is visible to the veto and never used for grounding', async (t) => {
  const { send, requests, service } = await setup(t, enabled, (r) =>
    r.factUpdate.proposal ? { keep: [false] } : keepPaper,
  );
  await send([message('a', initial, { sourceTime: '2026-12-01T01:00:00Z' })]);
  const veto = 'I no longer want dotted paper.';
  await send([message('v', veto, { sourceTime: '2026-12-03T01:00:00Z' })], { title: 'Paper' });
  await send([message('b', change)], conflict);
  assert.equal(requests.length, 2);
  for (const r of requests) assert.deepEqual(r.factUpdate.backgroundForVetoOnly, [veto]);
  assert.deepEqual(await service.bySource(ctx, 'a'), []);
  assert.equal((await service.bySource(ctx, 'v'))[0].content, veto);
});

test('manual corrections and their old evidence stay outside the review input', async (t) => {
  const { send, requests, service, organizers } = await setup(t, enabled, accept);
  await send([message('a', initial, { sourceTime: '2026-12-01T01:00:00Z' })]);
  const hidden = 'Personal material for manual editing.';
  await send([message('manual', hidden, { sourceTime: '2026-12-02T01:00:00Z' })], {
    title: 'Other',
  });
  const [record] = await service.bySource(ctx, 'manual');
  const { revision } = await service.get(ctx, record.memoryId);
  await service.update(ctx, record.memoryId, revision, { content: 'Private revision.' });
  await send([message('b', change)], conflict);
  assert.equal(requests.length, 2);
  for (const prompt of [organizers.at(-1), ...requests.map(memoryGenerationPrompt)]) {
    assert(!prompt.includes(hidden));
    assert(!prompt.includes('Private revision.'));
  }
});
