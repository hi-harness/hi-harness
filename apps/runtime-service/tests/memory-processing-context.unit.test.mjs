import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryProcessing } from '../dist/bootstrap/memory/memory-processing.js';

const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
  principalId: 'a',
  requestId: 'r',
  traceId: 'r',
};

function createInMemoryStorage(onPut) {
  const tables = new Map();
  const table = (name) => {
    let map = tables.get(name);
    if (!map) {
      map = new Map();
      tables.set(name, map);
    }
    return map;
  };
  return {
    tables,
    transaction: async (_context, operation) =>
      operation({
        get: async (collection, id) => table(collection).get(id) ?? null,
        list: async (collection) => ({ items: [...table(collection).values()] }),
        put: async (collection, { id, expectedRevision, value }) => {
          const current = table(collection).get(id);
          assert.equal(expectedRevision, current?.revision ?? null);
          const row = { id, revision: (current?.revision ?? 0) + 1, value };
          table(collection).set(id, row);
          onPut?.(collection, value);
          return row;
        },
        delete: async (collection, id) => {
          table(collection).delete(id);
        },
      }),
  };
}

test(
  'only an explicit runtime opt-in reviews independent facts across sessions',
  { timeout: 5000 },
  async (t) => {
    const priorFlag = process.env.HH_MEMORY_PRESERVE_CONFLICT_PREFERENCES;
    t.after(() => {
      if (priorFlag === undefined) delete process.env.HH_MEMORY_PRESERVE_CONFLICT_PREFERENCES;
      else process.env.HH_MEMORY_PRESERVE_CONFLICT_PREFERENCES = priorFlag;
    });
    const retained = 'I prefer window seats.';
    const earlier = 'I travel by train. ' + retained;
    const later = 'I now travel by bus.';
    const facts = [
      { fact: retained, support: retained, sourceId: 'message:first', quote: retained },
    ];
    for (const [flag, enabled, expectedReviews] of [
      [undefined, false, []],
      ['false', false, []],
      ['1', true, ['propose', 'verify']],
    ]) {
      if (flag === undefined) delete process.env.HH_MEMORY_PRESERVE_CONFLICT_PREFERENCES;
      else process.env.HH_MEMORY_PRESERVE_CONFLICT_PREFERENCES = flag;
      const completed = Promise.withResolvers();
      const storage = createInMemoryStorage((collection, value) => {
        if (collection === 'memory-processing' && value.conversations.recent?.batchedSeq === 1)
          completed.resolve();
      });
      const reviews = [];
      const processing = createMemoryProcessing({
        storage,
        conversations: {
          syncCursor: async () => 'c1',
          list: async () => [{ conversationId: 'first' }, { conversationId: 'recent' }],
          get: async (_, conversationId) => ({ conversationId }),
          history: async (_, conversationId) => ({
            items: [
              {
                conversationId,
                messageId: conversationId,
                seq: 1,
                role: 'user',
                text: conversationId === 'first' ? earlier : later,
                createdAt:
                  conversationId === 'first' ? '2026-01-01T10:00:00Z' : '2026-01-02T10:00:00Z',
              },
            ],
          }),
        },
        model: {
          model: 'test-model',
          contextWindow: 128_000,
          async generate(_, request) {
            if (request.factUpdate) {
              reviews.push(request.factUpdate.proposal ? 'verify' : 'propose');
              return {
                output: request.factUpdate.proposal ? { keep: [true] } : { facts },
              };
            }
            const [{ sourceId, text }] = request.sessions;
            return {
              output: [
                {
                  type: 'add',
                  memory_type: 'user',
                  title: 'Travel',
                  description: text,
                  content: text,
                  confidence: 0.9,
                  global: false,
                  occur_date: null,
                  valid_to: null,
                  update_time: '2026-01-02 10:00:00',
                  evidence: [{ sourceId, quote: text }],
                  target:
                    text === later ? [{ type: 'conflict', memory_path: 'M1', global: false }] : [],
                },
              ],
            };
          },
        },
      });
      t.after(() => processing.close());
      processing.resume(context);
      await completed.promise;
      await processing.close();
      const docs = [...storage.tables.get('memory-documents').values()].map((r) => r.value.content);
      assert.deepEqual(docs.sort(), enabled ? [later, retained].sort() : [later]);
      assert.deepEqual(reviews, expectedReviews, flag);
    }
  },
);

test('incremental session generation attaches read-only prior turns before batchedSeq via conversations.snapshot', async () => {
  const storage = createInMemoryStorage();
  const past = new Date(Date.now() - 20 * 60_000).toISOString();
  await storage.transaction(context, async (tx) => {
    await tx.put('memory-processing', {
      id: 'current',
      expectedRevision: null,
      value: {
        cursor: 'c1',
        conversations: {
          'conv-1': {
            batchedSeq: 2,
            lastSeq: 3,
            lastAt: Date.now() - 20 * 60_000,
            windowStartedAt: Date.now() - 20 * 60_000,
            oldestEventAt: null,
            queries: 1,
            eventCount: 0,
          },
        },
      },
    });
  });

  const capturedRequests = [];
  let doneResolve;
  const generatedOnce = new Promise((resolve) => {
    doneResolve = resolve;
  });

  const snapshotCalls = [];
  const processing = createMemoryProcessing({
    storage,
    model: {
      model: 'test-model',
      contextWindow: 128_000,
      async generate(_ctx, request) {
        capturedRequests.push(request);
        doneResolve();
        return { output: [] };
      },
    },
    conversations: {
      changes: async () => ({ cursor: 'c1', changes: [], hasMore: false }),
      syncCursor: async () => 'c1',
      list: async () => [],
      get: async () => ({ conversationId: 'conv-1' }),
      history: async (_ctx, _id, query) => {
        assert.equal(query.afterSeq, 2);
        return {
          items: [
            {
              messageId: 'm3',
              conversationId: 'conv-1',
              seq: 3,
              role: 'user',
              text: '把上线时间改到周五吧。',
              createdAt: past,
            },
          ],
        };
      },
      snapshot: async (_ctx, id, options) => {
        snapshotCalls.push({ id, options });
        return {
          cursor: 'c1',
          conversations: [{ conversationId: 'conv-1' }],
          turns: [],
          messages: [
            {
              messageId: 'm0',
              conversationId: 'conv-1',
              seq: 1,
              role: 'system',
              text: 'internal status',
              createdAt: past,
            },
            {
              messageId: 'm1',
              conversationId: 'conv-1',
              seq: 1,
              role: 'user',
              text: '我们在讨论北辰项目的上线排期。',
              createdAt: past,
            },
            {
              messageId: 'm2',
              conversationId: 'conv-1',
              seq: 2,
              role: 'assistant',
              text: '收到，目前是下周三。',
              createdAt: past,
            },
          ],
        };
      },
    },
  });

  processing.resume(context);
  await generatedOnce;
  await processing.close();

  assert.equal(snapshotCalls.length, 1);
  assert.equal(snapshotCalls[0].id, 'conv-1');
  assert.equal(snapshotCalls[0].options.beforeSeq, 3);
  assert.equal(snapshotCalls[0].options.includeRunDetails, false);
  assert.equal(capturedRequests.length, 1);
  assert.deepEqual(
    capturedRequests[0].sessions.map((s) => s.sourceId),
    ['message:m3'],
  );
  assert.deepEqual(
    capturedRequests[0].sessionContext?.map((s) => s.sourceId),
    ['message:m1', 'message:m2'],
  );
});

test('incremental session lookback pages backwards past system and transcriptOnly records with includeRunDetails: false', async () => {
  const storage = createInMemoryStorage();
  const past = new Date(Date.now() - 20 * 60_000).toISOString();
  await storage.transaction(context, async (tx) => {
    await tx.put('memory-processing', {
      id: 'current',
      expectedRevision: null,
      value: {
        cursor: 'c1',
        conversations: {
          'conv-paged': {
            batchedSeq: 26,
            lastSeq: 27,
            lastAt: Date.now() - 20 * 60_000,
            windowStartedAt: Date.now() - 20 * 60_000,
            oldestEventAt: null,
            queries: 1,
            eventCount: 0,
          },
        },
      },
    });
  });

  const capturedRequests = [];
  let doneResolve;
  const generatedOnce = new Promise((resolve) => {
    doneResolve = resolve;
  });

  const snapshotCalls = [];
  const processing = createMemoryProcessing({
    storage,
    model: {
      model: 'test-model',
      contextWindow: 128_000,
      async generate(_ctx, request) {
        capturedRequests.push(request);
        doneResolve();
        return { output: [] };
      },
    },
    conversations: {
      changes: async () => ({ cursor: 'c1', changes: [], hasMore: false }),
      syncCursor: async () => 'c1',
      list: async () => [],
      get: async () => ({ conversationId: 'conv-paged' }),
      history: async () => ({
        items: [
          {
            messageId: 'm27',
            conversationId: 'conv-paged',
            seq: 27,
            role: 'user',
            text: '改到周六吧。',
            createdAt: past,
          },
        ],
      }),
      snapshot: async (_ctx, id, options) => {
        snapshotCalls.push({ id, options });
        assert.equal(options.includeRunDetails, false);
        if (options.beforeSeq === 27) {
          // Page 1: 24 non-memory system/transcriptOnly entries right before batchedSeq
          return {
            cursor: 'c1',
            hasEarlier: true,
            conversations: [{ conversationId: 'conv-paged' }],
            turns: [],
            messages: Array.from({ length: 24 }, (_, idx) => ({
              messageId: `sys-${idx + 3}`,
              conversationId: 'conv-paged',
              seq: idx + 3,
              role: idx % 2 === 0 ? 'system' : 'assistant',
              transcriptOnly: idx % 2 === 1,
              text: `noise-${idx}`,
              createdAt: past,
            })),
          };
        }
        // Page 2: real prior user/assistant turns
        return {
          cursor: 'c1',
          hasEarlier: false,
          conversations: [{ conversationId: 'conv-paged' }],
          turns: [],
          messages: [
            {
              messageId: 'm1',
              conversationId: 'conv-paged',
              seq: 1,
              role: 'user',
              text: '北辰项目计划周五评审。',
              createdAt: past,
            },
            {
              messageId: 'm2',
              conversationId: 'conv-paged',
              seq: 2,
              role: 'assistant',
              text: '好的，记下周五评审。',
              createdAt: past,
            },
          ],
        };
      },
    },
  });

  processing.resume(context);
  await generatedOnce;
  await processing.close();

  assert.equal(snapshotCalls.length, 2);
  assert.equal(snapshotCalls[0].options.beforeSeq, 27);
  assert.equal(snapshotCalls[1].options.beforeSeq, 3);
  assert.deepEqual(
    capturedRequests[0].sessionContext?.map((s) => s.sourceId),
    ['message:m1', 'message:m2'],
  );
});
