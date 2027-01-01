import assert from 'node:assert/strict';
import test from 'node:test';
import { computeMemoryModelBudget, DEFAULT_UNKNOWN_MEMORY_INPUT_BUDGET } from '../dist/index.js';
import {
  createLlmMemoryModel,
  createCodexMemoryModel,
  createMemoryService,
  prepareMemoryBatches,
} from '../dist/generation.js';
import { estimateMemoryInputTokens } from '../dist/generation-request.js';

const context = {
  scope: { tenantId: 'tenant', accountId: 'account', agentId: 'agent' },
  principalId: 'account',
  requestId: 'req',
  traceId: 'trace',
};
const now = '2026-11-12T09:00:00Z';
const input = {
  environment: { now, timezone: 'UTC', user: '', goals: [] },
  sessions: [],
  events: [
    {
      sourceId: 'event',
      role: 'event',
      sourceTime: now,
      receivedAt: now,
      timezone: null,
      text: 'Atlas passed.',
    },
  ],
};

function storageFor(memories = [], residentIds = []) {
  const records = new Map();
  const tx = {
    get: (collection, id) => records.get(collection + '/' + id),
    list: (collection) => ({
      items:
        collection === 'memory-documents'
          ? memories.map((value) => ({ id: value.memoryId, revision: 1, value }))
          : [],
    }),
    put(collection, { id, value, expectedRevision }) {
      const record = { id, value, revision: (expectedRevision ?? 0) + 1 };
      records.set(collection + '/' + id, record);
      return record;
    },
  };
  tx.put('memory-state', {
    id: 'current',
    value: {
      superseded: {},
      conflicts: [],
      promotedIds: residentIds,
      residentIds,
      removed: {},
      managedText: '',
    },
  });
  return { transaction: async (_, run) => run(tx) };
}

test('unknown input is usable in full, and explicit limits account for framing and adapter reserve', async () => {
  const unknown = computeMemoryModelBudget();
  assert.equal(unknown.inputBudget, DEFAULT_UNKNOWN_MEMORY_INPUT_BUDGET);
  assert.equal(unknown.inputBudget, 16_384);
  assert.equal(unknown.contextWindow, undefined);
  assert.equal(unknown.sources.contextWindow, 'unknown');
  assert.equal(computeMemoryModelBudget({ unknownInputBudget: 300_000 }).inputBudget, 100_000);
  const budget = computeMemoryModelBudget({
    contextWindow: 40_000,
    maxInputTokens: 20_000,
    maxOutputTokens: 3000,
    inputTokenReserve: 100,
    sources: { maxInputTokens: 'live-catalog' },
  });
  assert.equal(budget.inputBudget, 18_876);
  assert.equal(budget.outputBudget, 3000);
  assert.equal(budget.sources.maxInputTokens, 'live-catalog');
  const codex = createCodexMemoryModel({ contextWindow: 40_000 });
  assert.equal((await codex.budgetFor(context)).inputBudget, 40_000 - 16_000 - 8192 - 1024);
  assert.equal((await codex.budgetFor(context)).sources.contextWindow, 'explicit');
  assert.equal(createCodexMemoryModel().contextWindow, undefined);
  const tiny = computeMemoryModelBudget({ contextWindow: 8192 });
  assert.ok(tiny.outputBudget >= 512);
  const { batches } = await prepareMemoryBatches(input, { model: 'tiny', contextWindow: 8192 });
  assert.ok(batches[0].inputTokenUpperBound + tiny.outputBudget + 1024 <= 8192);
  await assert.rejects(
    prepareMemoryBatches(input, { model: 'tiny', contextWindow: 2048 }),
    /memory_environment_exceeds_budget/,
  );
});

test('concurrent profile and settings calls use scoped output limits and recheck before dispatch', async () => {
  const calls = [];
  const complete = async (ctx, { maxOutputTokens }) => {
    calls.push([ctx.principalId, maxOutputTokens]);
    return '[]';
  };
  let limit = 1200;
  const options = {
    resolve: async (ctx) =>
      ctx.principalId === 'profile' ? { kind: 'profile' } : { kind: 'settings', settings: {} },
    resolveBudget: async (ctx) =>
      computeMemoryModelBudget({ maxOutputTokens: ctx.principalId === 'profile' ? 700 : limit }),
    completeProfile: complete,
    complete,
  };
  const model = createLlmMemoryModel(options);
  const explicit = createLlmMemoryModel({ ...options, contextWindow: 60_000 });
  assert.equal((await explicit.budgetFor(context)).sources.contextWindow, 'explicit');
  const { batches } = await prepareMemoryBatches(input, model);
  const request = batches[0].request;
  const first = await model.budgetFor(context);
  await Promise.all([
    model.generate(context, request, { budget: first }),
    model.generate({ ...context, principalId: 'profile' }, request),
  ]);
  assert.deepEqual(calls.sort(), [
    ['account', 1200],
    ['profile', 700],
  ]);
  assert.equal(model.contextWindow, undefined);
  limit = 600;
  await assert.rejects(
    model.generate(context, request, { budget: first }),
    /memory_model_budget_changed/,
  );
  assert.equal(calls.length, 2);
});

test('30 Chinese memories below the byte cap leave 2048 input tokens for new sources', async () => {
  const memories = Array.from({ length: 30 }, (_, i) => ({
    memoryId: 'id' + i,
    type: 'observation',
    title: i === 28 ? 'Atlas' : 'Project',
    content: '晶圓蝕刻良率'.repeat(65),
    origin: 'memory-compress',
    applicability: 'user',
    evidence: [{ sourceId: 'old', quote: '晶圓' }],
    sources: [],
    createdAt: now,
  }));
  const bytes = Buffer.byteLength(JSON.stringify(memories));
  assert.ok(bytes > 41_000 && bytes < 44_000, String(bytes));
  const service = createMemoryService(storageFor(memories, ['id29']), {
    model: 'unknown',
    async generate(_, request, { budget }) {
      assert.ok(Object.isFrozen(budget) && Object.isFrozen(budget.sources));
      const selected = request.existingContext.memories;
      assert.ok(selected.length < 30);
      assert.deepEqual(
        selected.slice(0, 2).map((m) => m.memoryId),
        ['id29', 'id28'],
      );
      assert.ok(estimateMemoryInputTokens({ ...request, events: [] }) <= 16_384 - 2048);
      return { output: [] };
    },
  });
  assert.equal((await service.generate(context, input)).batches, 1);
  const replay = await service.generate(context, {
    ...input,
    environment: { ...input.environment, now: '2027-01-01T00:00:00Z' },
  });
  assert.equal(replay.reused, 1);
});

test('a shrinking budget repacks only the uncommitted suffix of a split source', async () => {
  const text = 'Atlas passed. '.repeat(6200).trim();
  const large = computeMemoryModelBudget({ unknownInputBudget: 12_000 });
  const small = computeMemoryModelBudget({ unknownInputBudget: 6000 });
  const sent = [];
  let active = large;
  let attempts = 0;
  const service = createMemoryService(
    storageFor(),
    {
      model: 'dynamic',
      budgetFor: async () => active,
      async generate(_, request, { budget }) {
        assert.equal(budget.inputBudget, active.inputBudget);
        assert.ok(estimateMemoryInputTokens(request) <= budget.inputBudget);
        sent.push(...request.events.map((event) => event.text));
        return { output: [] };
      },
    },
    {
      onTrace(trace) {
        if (trace.stage === 'C4a' && ++attempts === 2) active = small;
      },
    },
  );
  const result = await service.generate(context, {
    ...input,
    events: [{ ...input.events[0], text }],
  });
  assert.ok(sent.length > 2);
  assert.equal(sent.join(''), text);
  assert.equal(result.batches, attempts - 1);
});

test('a changed limit before commit discards stale decisions and shares one snapshot per attempt', async () => {
  const live = structuredClone(computeMemoryModelBudget({ maxOutputTokens: 4096 }));
  const attempts = [];
  const service = createMemoryService(storageFor(), {
    model: 'mutable-host',
    budgetFor: async () => live,
    async generate(_, request, { budget }) {
      if (request.adjudication) {
        assert.equal(budget, attempts.at(-1));
        live.outputBudget = 2048;
        return {
          output: {
            decision: 'skip',
            previousId: null,
            conflictMemoryIds: [],
            reason: 'No follow-up required.',
            mergedExperience: null,
          },
        };
      }
      attempts.push(budget);
      return {
        output: {
          memories: [
            {
              key: 'check',
              type: 'observation',
              title: 'Atlas',
              content: 'Atlas passed.',
              evidence: [{ sourceId: 'event', quote: 'Atlas passed.' }],
              certainty: 'reported',
              applicability: 'user',
              originalTime: null,
              occurredAt: null,
              validFrom: null,
              validTo: null,
              uncertainty: null,
            },
          ],
          supersede: [],
          conflicts: [],
          promote: [],
        },
      };
    },
  });
  const result = await service.generate(context, input);
  assert.deepEqual(
    attempts.map((budget) => budget.outputBudget),
    [4096, 2048],
  );
  assert.equal(result.filtered, 1);
  assert.equal(result.batches, 1);
  assert.equal((await service.generate(context, input)).reused, 1);
});

test('planning can resolve a direct budget without loading credentials or changing batch identity', async (t) => {
  const references = [];
  let selections = 0;
  const model = createLlmMemoryModel({
    async resolve() {
      selections++;
      return {
        kind: 'direct',
        direct: {
          provider: 'openai-compatible',
          model: 'test',
          endpoint: 'https://example.invalid',
          timeoutMs: 5000,
          maxOutputTokens: 8192,
        },
      };
    },
    async resolveBudget(_, ref) {
      references.push(ref?.kind ?? null);
      return computeMemoryModelBudget({ maxOutputTokens: 1700 });
    },
  });
  const budget = await model.budgetFor(context);
  assert.equal(selections, 0);
  const prepared = await prepareMemoryBatches(input, model, undefined, budget);
  const legacy = await prepareMemoryBatches(input, { model: model.model, contextWindow: 128_000 });
  assert.equal(prepared.batches[0].batchId, legacy.batches[0].batchId);
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    assert.equal(JSON.parse(init.body).max_tokens, 1700);
    return Response.json({ choices: [{ message: { content: '[]' } }] });
  });
  await model.generate(context, prepared.batches[0].request, { budget });
  assert.deepEqual(references, [null, 'direct']);
});
