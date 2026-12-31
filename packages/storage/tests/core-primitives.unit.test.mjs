import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EVENT_COLLECTIONS,
  InMemoryVersionTracker,
  KeyedSerialQueue,
  LOGICAL_ENTITY_TYPES,
  MONOTONIC_SEQUENCE_ENTITY_TYPES,
  MonotonicIdAllocator,
  PrimaryReadGateway,
  RecordCache,
  SerialQueue,
  StreamLockManager,
  agentStreamKey,
  cloneMutationBatch,
  deserializeMutationBatch,
  estimateBatchBytes,
  isLogicalEntityType,
  parseStreamKey,
  resolveEntityStreamDomain,
  resolveRecordStreamDomain,
  resolveRecordStreamKey,
  serializeMutationBatch,
  sharedStreamKey,
} from '../dist/core/index.js';

const scopeA = { tenantId: 'tenant-1', accountId: 'acct-1', agentId: 'agent-a' };
const scopeB = { tenantId: 'tenant-1', accountId: 'acct-1', agentId: 'agent-b' };
const sharedScope = { tenantId: 'tenant-1', accountId: 'acct-1', agentId: '' };

describe('stream-key routing (1+3N)', () => {
  it('routes exactly the 14 EVENT_COLLECTIONS to events and all others to main', () => {
    const expectedEventCollections = [
      'events',
      'event_batches',
      'event_deliveries',
      'event_delivery_queue',
      'event_inbox',
      'event_legacy_archive',
      'event_queue',
      'event_requests',
      'event_source_progress',
      'event_storage',
      'channel_event_batches',
      'channel_checkpoints',
      'memory-event-admissions',
      'memory-event-queue',
    ];
    assert.equal(EVENT_COLLECTIONS.size, 14);
    for (const collection of expectedEventCollections) {
      assert.equal(EVENT_COLLECTIONS.has(collection), true, `missing ${collection}`);
      assert.equal(resolveRecordStreamDomain('agent-a', collection), 'events');
      assert.equal(resolveRecordStreamKey(scopeA, collection), 'pa:tenant-1:acct-1:agent-a:events');
    }

    for (const mainCollection of [
      'conversation-views',
      'conversation-messages',
      'schedules',
      'output-requests',
      'unknown-future-collection',
      'third-party-plugin-state',
    ]) {
      assert.equal(resolveRecordStreamDomain('agent-a', mainCollection), 'main');
      assert.equal(
        resolveRecordStreamKey(scopeA, mainCollection),
        'pa:tenant-1:acct-1:agent-a:main',
      );
    }
  });

  it('routes empty or omitted agentId to shared regardless of collection', () => {
    assert.equal(sharedStreamKey(), 'shared');
    assert.equal(resolveRecordStreamDomain('', 'agent_directory_v1'), 'shared');
    assert.equal(resolveRecordStreamDomain('', 'events'), 'shared');
    assert.equal(resolveRecordStreamKey(sharedScope, 'agent_directory_v1'), 'shared');
    assert.equal(
      resolveRecordStreamKey({ tenantId: 'tenant-1', accountId: 'acct-1' }, 'events'),
      'shared',
    );
  });

  it('builds and parses streamKeys cleanly, including colons in scope parts', () => {
    const colonScope = { tenantId: 't:1', accountId: 'a:2', agentId: 'ag:3' };
    const key = agentStreamKey(colonScope, 'memory');
    assert.equal(key, 'pa:t%3A1:a%3A2:ag%3A3:memory');
    assert.deepEqual(parseStreamKey(key), { domain: 'memory', scope: colonScope });
    assert.deepEqual(parseStreamKey(sharedStreamKey()), { domain: 'shared' });
    assert.throws(() => agentStreamKey({ tenantId: 't', accountId: 'a', agentId: '' }, 'main'));
  });
});

describe('mutations (4 primitives, serialization, byte estimation)', () => {
  it('defines exhaustive logical entity types mapped to 1+3N domains', () => {
    assert.equal(LOGICAL_ENTITY_TYPES.length, 27);
    assert.equal(isLogicalEntityType('goal'), true);
    assert.equal(isLogicalEntityType('device_grant'), true);
    assert.equal(isLogicalEntityType('memory_chunk'), true);
    assert.equal(isLogicalEntityType('not_a_real_entity'), false);

    assert.equal(resolveEntityStreamDomain('account'), 'shared');
    assert.equal(resolveEntityStreamDomain('device_grant'), 'shared');
    assert.equal(resolveEntityStreamDomain('guest_space'), 'shared');
    assert.equal(resolveEntityStreamDomain('outbox', ''), 'shared');
    assert.equal(resolveEntityStreamDomain('outbox', 'agent-a'), 'main');
    assert.equal(resolveEntityStreamDomain('goal'), 'planning');
    assert.equal(resolveEntityStreamDomain('model_usage'), 'stats');
    assert.equal(resolveEntityStreamDomain('memory_document'), 'memory');
    assert.equal(resolveEntityStreamDomain('recent_jsonl_chunk'), 'memory');
  });

  it('round-trips all 4 primitives and Uint8Array blobs including sliced views and empty buffers', () => {
    const backing = new Uint8Array([9, 10, 11, 12, 13, 14, 15]);
    const slicedBlob = backing.subarray(2, 5); // [11, 12, 13] with byteOffset = 2
    const emptyBlob = new Uint8Array(0);
    const vectorBlob = new Uint8Array(new Float32Array([0.25, -0.5, 1.0]).buffer);

    const batch = {
      batchId: 'batch-1',
      streamKey: agentStreamKey(scopeA, 'memory'),
      committedAt: '2026-12-05T04:00:00.000Z',
      mutations: [
        {
          op: 'record.put',
          scope: scopeA,
          streamDomain: 'main',
          collection: 'conversation-views',
          id: 'conv-1',
          revision: 3,
          expectedRevision: 2,
          value: {
            title: 'Hello',
            // User JSON containing an arbitrary key must remain untouched.
            nested: { __hhBlobBase64: 'not-a-blob' },
          },
        },
        {
          op: 'record.delete',
          scope: scopeA,
          streamDomain: 'main',
          collection: 'conversation-views',
          id: 'conv-old',
        },
        {
          op: 'entity.put',
          entityType: 'memory_graph',
          scope: scopeA,
          key: ['mem-1', 'fact-1'],
          state: {
            factId: 'fact-1',
            revision: 1,
            statement: 'User likes green tea',
          },
          blobs: {
            vector: vectorBlob,
            sliced: slicedBlob,
            empty: emptyBlob,
          },
        },
        {
          op: 'entity.delete',
          entityType: 'memory_chunk',
          scope: scopeA,
          target: { kind: 'parent', parentKey: 'mem-1' },
        },
        {
          op: 'entity.delete',
          entityType: 'prompt_capture',
          scope: scopeA,
          target: { kind: 'before', field: 'captured_at', cutoff: '2026-11-28T00:00:00.000Z' },
        },
        {
          op: 'entity.delete',
          entityType: 'recent_message',
          scope: scopeA,
          target: { kind: 'key', key: [42] },
        },
      ],
    };

    const json = serializeMutationBatch(batch);
    assert.equal(json.includes('\n'), false, 'must remain single-line NDJSON-safe');
    const restored = deserializeMutationBatch(json);

    // Check binary fidelity and plain Uint8Array instances
    const entityPut = restored.mutations[2];
    assert.equal(entityPut.op, 'entity.put');
    assert.equal(entityPut.blobs.vector instanceof Uint8Array, true);
    assert.equal(Buffer.isBuffer(entityPut.blobs.vector), false);
    assert.deepEqual(entityPut.blobs.vector, vectorBlob);
    assert.deepEqual(entityPut.blobs.sliced, new Uint8Array([11, 12, 13]));
    assert.deepEqual(entityPut.blobs.empty, new Uint8Array(0));

    // Check user JSON untouched
    const recPut = restored.mutations[0];
    assert.equal(recPut.op, 'record.put');
    assert.deepEqual(recPut.value, {
      title: 'Hello',
      nested: { __hhBlobBase64: 'not-a-blob' },
    });

    // Check full batch equality after normalizing subarray to standalone Uint8Array
    assert.deepEqual(restored, {
      ...batch,
      mutations: batch.mutations.map((m, idx) =>
        idx === 2
          ? {
              ...m,
              blobs: {
                vector: vectorBlob,
                sliced: new Uint8Array([11, 12, 13]),
                empty: emptyBlob,
              },
            }
          : m,
      ),
    });
  });

  it('estimates batch byte size accurately across records and binary blobs', () => {
    const small = {
      batchId: 'b1',
      streamKey: sharedStreamKey(),
      committedAt: '2026-12-05T00:00:00.000Z',
      mutations: [
        {
          op: 'record.put',
          scope: sharedScope,
          streamDomain: 'shared',
          collection: 'agent_directory_v1',
          id: 'directory',
          revision: 1,
          value: { ok: true },
        },
      ],
    };
    const bigBlob = new Uint8Array(4096);
    const large = {
      ...small,
      mutations: [
        ...small.mutations,
        {
          op: 'entity.put',
          entityType: 'prompt_capture',
          scope: scopeA,
          key: 'cap-1',
          state: { text: 'a'.repeat(1024) },
          blobs: { body: bigBlob },
        },
      ],
    };
    const smallBytes = estimateBatchBytes(small);
    const largeBytes = estimateBatchBytes(large);
    assert.ok(smallBytes > 0);
    assert.ok(largeBytes - smallBytes >= 4096 + 1024);
  });

  it('cloneMutationBatch creates an isolated deep snapshot of JSON values and Uint8Array blobs', () => {
    const backing = new Uint8Array([10, 20, 30, 40]);
    const payload = { nested: { count: 1, tags: ['a'] } };
    const state = { title: 'orig', items: [1, 2] };
    const batch = {
      batchId: 'clone-1',
      streamKey: agentStreamKey(scopeA, 'main'),
      committedAt: '2026-12-05T00:00:00.000Z',
      mutations: [
        {
          op: 'record.put',
          scope: scopeA,
          streamDomain: 'main',
          collection: 'docs',
          id: 'd1',
          revision: 1,
          value: payload,
        },
        {
          op: 'entity.put',
          entityType: 'prompt_capture',
          scope: scopeA,
          key: ['k1'],
          state,
          blobs: { body: backing.subarray(1, 3) },
        },
      ],
    };

    const snapshot = cloneMutationBatch(batch);

    // Mutate caller-owned objects & underlying typed-array memory after cloning.
    payload.nested.count = 999;
    payload.nested.tags.push('mutated');
    state.title = 'mutated';
    state.items.push(3);
    backing[1] = 255;
    backing[2] = 255;

    assert.deepEqual(snapshot.mutations[0].value, { nested: { count: 1, tags: ['a'] } });
    assert.deepEqual(snapshot.mutations[1].state, { title: 'orig', items: [1, 2] });
    assert.deepEqual(snapshot.mutations[1].blobs.body, new Uint8Array([20, 30]));
  });
});

describe('StreamLockManager', () => {
  it('enforces strict FIFO serialization on the same streamKey and cleans up idle keys', async () => {
    const locks = new StreamLockManager();
    const key = agentStreamKey(scopeA, 'main');
    const order = [];
    let running = 0;
    let maxConcurrent = 0;

    const task = (id, delayMs) =>
      locks.runExclusive(key, async () => {
        running++;
        maxConcurrent = Math.max(maxConcurrent, running);
        order.push(`start:${id}`);
        await new Promise((r) => setTimeout(r, delayMs));
        order.push(`end:${id}`);
        running--;
        return id;
      });

    const results = await Promise.all([task(1, 25), task(2, 5), task(3, 1)]);
    assert.deepEqual(results, [1, 2, 3]);
    assert.equal(maxConcurrent, 1);
    assert.deepEqual(order, ['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3']);
    assert.equal(locks.activeCount, 0);
  });

  it('allows full parallelism across different streamKeys', async () => {
    const locks = new StreamLockManager();
    const key1 = agentStreamKey(scopeA, 'main');
    const key2 = agentStreamKey(scopeA, 'events');

    let enteredBoth = false;
    let release1;
    let release2;
    const gate1 = new Promise((r) => {
      release1 = r;
    });
    const gate2 = new Promise((r) => {
      release2 = r;
    });

    const p1 = locks.runExclusive(key1, async () => {
      release1();
      await gate2;
      enteredBoth = true;
      return 'k1';
    });
    const p2 = locks.runExclusive(key2, async () => {
      await gate1;
      release2();
      return 'k2';
    });

    const results = await Promise.all([p1, p2]);
    assert.equal(enteredBoth, true);
    assert.deepEqual(results, ['k1', 'k2']);
    assert.equal(locks.activeCount, 0);
  });

  it('propagates errors without deadlocking subsequent queued tasks and cleans up keys', async () => {
    const locks = new StreamLockManager();
    const key = sharedStreamKey();

    const p1 = locks.runExclusive(key, async () => {
      await new Promise((r) => setTimeout(r, 5));
      throw new Error('async_boom');
    });
    const p2 = locks.runExclusive(key, () => {
      throw new Error('sync_boom');
    });
    const p3 = locks.runExclusive(key, () => 'recovered');

    await assert.rejects(p1, /async_boom/);
    await assert.rejects(p2, /sync_boom/);
    assert.equal(await p3, 'recovered');
    assert.equal(locks.activeCount, 0);
  });
});

describe('SerialQueue & KeyedSerialQueue', () => {
  it('SerialQueue enforces FIFO order, isolates sync/async errors, and idle() drains without rejecting', async () => {
    const queue = new SerialQueue();
    const order = [];

    const p1 = queue.run(async () => {
      order.push('start:1');
      await new Promise((r) => setTimeout(r, 15));
      order.push('end:1');
      throw new Error('async_fail');
    });
    const p2 = queue.run(() => {
      order.push('sync:2');
      throw new Error('sync_fail');
    });
    const p3 = queue.run(async () => {
      order.push('start:3');
      await new Promise((r) => setTimeout(r, 5));
      order.push('end:3');
      return 'ok';
    });

    const idlePromise = queue.idle();
    await assert.rejects(p1, /async_fail/);
    await assert.rejects(p2, /sync_fail/);
    assert.equal(await p3, 'ok');
    await idlePromise;
    assert.deepEqual(order, ['start:1', 'end:1', 'sync:2', 'start:3', 'end:3']);
  });

  it('KeyedSerialQueue serializes same key, parallelizes distinct keys, and cleans up idle keys', async () => {
    const queue = new KeyedSerialQueue();
    const order = [];
    let releaseA;
    const gateA = new Promise((r) => {
      releaseA = r;
    });

    const p1 = queue.run('k1', async () => {
      order.push('k1:1:start');
      await gateA;
      order.push('k1:1:end');
      throw new Error('k1_fail');
    });
    const p2 = queue.run('k1', () => {
      order.push('k1:2');
      return 'k1-ok';
    });
    const p3 = queue.run('k2', () => {
      order.push('k2:1');
      releaseA();
      return 'k2-ok';
    });

    assert.equal(queue.activeCount, 2);
    assert.equal(await p3, 'k2-ok');
    await assert.rejects(p1, /k1_fail/);
    assert.equal(await p2, 'k1-ok');
    assert.equal(queue.activeCount, 0);
    assert.deepEqual(order, ['k1:1:start', 'k2:1', 'k1:1:end', 'k1:2']);
  });
});

describe('MonotonicIdAllocator', () => {
  it('lazily seeds globally per entityType, serializes concurrent allocations, and re-seeds after reset on primary switch', async () => {
    assert.deepEqual(MONOTONIC_SEQUENCE_ENTITY_TYPES, [
      'goal_progress',
      'recent_message',
      'recent_jsonl_chunk',
    ]);

    const maxSeqCalls = [];
    let currentPrimary = {
      async maxSeq(entityType) {
        maxSeqCalls.push({ primary: 'p1', entityType });
        // Artificial delay to verify concurrent callers serialize and only seed once.
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (entityType === 'goal_progress') return 10;
        if (entityType === 'recent_message') return 0;
        return 100;
      },
    };

    const allocator = new MonotonicIdAllocator(() => currentPrimary);

    const [p1, p2] = await Promise.all([
      allocator.next('goal_progress'),
      allocator.next('goal_progress'),
    ]);
    assert.deepEqual([p1, p2], [11, 12]);
    assert.equal(await allocator.next('recent_message'), 1);
    assert.deepEqual(await allocator.allocate('recent_jsonl_chunk', 3), [101, 102, 103]);
    assert.equal(allocator.peek('recent_jsonl_chunk'), 103);
    // maxSeq only queried once per entityType globally across all concurrent callers
    assert.equal(maxSeqCalls.length, 3);

    // Switch primary and reset allocator
    currentPrimary = {
      async maxSeq(entityType) {
        maxSeqCalls.push({ primary: 'p2', entityType });
        return 500;
      },
    };
    allocator.reset();
    assert.equal(allocator.peek('goal_progress'), undefined);
    assert.equal(await allocator.next('goal_progress'), 501);
    assert.equal(maxSeqCalls.length, 4);
    assert.equal(maxSeqCalls[3].primary, 'p2');
  });
});

describe('InMemoryVersionTracker', () => {
  it('tracks per-principal versions, bumps via applyBatch, and resets on primary switch', () => {
    const tracker = new InMemoryVersionTracker(true);
    const v1Alice = tracker.get(scopeA, 'alice');
    const v1Bob = tracker.get(scopeA, 'bob');
    assert.deepEqual(tracker.get(scopeA, 'alice'), v1Alice);

    // Goal mutation for alice bumps alice's goalsVersion, not bob's, and not tasksVersion
    tracker.applyBatch({
      batchId: 'b-goal',
      streamKey: agentStreamKey(scopeA, 'main'),
      committedAt: '2026-12-05T00:00:00.000Z',
      mutations: [
        {
          op: 'entity.put',
          entityType: 'goal',
          scope: scopeA,
          key: 'goal-1',
          state: { ownerPrincipalId: 'alice', title: 'Ship E1' },
        },
      ],
    });

    const v2Alice = tracker.get(scopeA, 'alice');
    const v2Bob = tracker.get(scopeA, 'bob');
    assert.notEqual(v2Alice.goalsVersion, v1Alice.goalsVersion);
    assert.equal(v2Alice.tasksVersion, v1Alice.tasksVersion);
    assert.deepEqual(v2Bob, v1Bob);

    // Goal-owned task mutation with ownerPrincipalId bumps only alice's tasksVersion, not bob's
    tracker.applyBatch({
      batchId: 'b-task-alice',
      streamKey: agentStreamKey(scopeA, 'main'),
      committedAt: '2026-12-05T00:00:00.000Z',
      mutations: [
        {
          op: 'entity.put',
          entityType: 'task',
          scope: scopeA,
          key: 'task-alice',
          state: { taskId: 'task-alice', goalId: 'goal-1', ownerPrincipalId: 'alice' },
        },
      ],
    });
    const v2bAlice = tracker.get(scopeA, 'alice');
    const v2bBob = tracker.get(scopeA, 'bob');
    assert.equal(v2bAlice.goalsVersion, v2Alice.goalsVersion);
    assert.notEqual(v2bAlice.tasksVersion, v2Alice.tasksVersion);
    assert.equal(v2bBob.tasksVersion, v2Bob.tasksVersion);

    // Goal-owned task delete with ownerPrincipalId bumps only alice's tasksVersion
    tracker.applyBatch({
      batchId: 'b-task-alice-del',
      streamKey: agentStreamKey(scopeA, 'main'),
      committedAt: '2026-12-05T00:00:00.000Z',
      mutations: [
        {
          op: 'entity.delete',
          entityType: 'task',
          scope: scopeA,
          target: { kind: 'key', key: 'task-alice' },
          ownerPrincipalId: 'alice',
        },
      ],
    });
    const v2cAlice = tracker.get(scopeA, 'alice');
    const v2cBob = tracker.get(scopeA, 'bob');
    assert.notEqual(v2cAlice.tasksVersion, v2bAlice.tasksVersion);
    assert.equal(v2cBob.tasksVersion, v2bBob.tasksVersion);

    // Scope-wide (conversation-owned) task mutation bumps tasksVersion for all principals in scopeA
    tracker.applyBatch({
      batchId: 'b-task',
      streamKey: agentStreamKey(scopeA, 'main'),
      committedAt: '2026-12-05T00:00:00.000Z',
      mutations: [
        {
          op: 'entity.delete',
          entityType: 'task',
          scope: scopeA,
          target: { kind: 'key', key: 'task-1' },
        },
      ],
    });

    const v3Alice = tracker.get(scopeA, 'alice');
    const v3Bob = tracker.get(scopeA, 'bob');
    assert.equal(v3Alice.goalsVersion, v2cAlice.goalsVersion);
    assert.notEqual(v3Alice.tasksVersion, v2cAlice.tasksVersion);
    assert.notEqual(v3Bob.tasksVersion, v2cBob.tasksVersion);

    // Non-planning batch does not bump anything
    tracker.applyBatch({
      batchId: 'b-rec',
      streamKey: agentStreamKey(scopeA, 'events'),
      committedAt: '2026-12-05T00:00:00.000Z',
      mutations: [
        {
          op: 'record.put',
          scope: scopeA,
          streamDomain: 'events',
          collection: 'events',
          id: 'e1',
          revision: 1,
          value: { kind: 'ping' },
        },
      ],
    });
    assert.deepEqual(tracker.get(scopeA, 'alice'), v3Alice);

    // Reset generates fresh versions
    tracker.reset();
    const v4Alice = tracker.get(scopeA, 'alice');
    assert.notEqual(v4Alice.goalsVersion, v3Alice.goalsVersion);
    assert.notEqual(v4Alice.tasksVersion, v3Alice.tasksVersion);
  });

  it('always returns fresh versions in non-exclusive mode', () => {
    const tracker = new InMemoryVersionTracker(false);
    const first = tracker.get(scopeA, 'alice');
    const second = tracker.get(scopeA, 'alice');
    assert.notEqual(first.goalsVersion, second.goalsVersion);
    assert.notEqual(first.tasksVersion, second.tasksVersion);
  });
});

describe('RecordCache & PrimaryReadGateway', () => {
  it('enforces LRU eviction by entry count and byte budget, with strict copy isolation', () => {
    const cache = new RecordCache({ maxEntries: 2, maxBytes: 1024 * 1024 });
    cache.set(scopeA, 'docs', 'k1', 1, { nested: { count: 1 } });
    cache.set(scopeA, 'docs', 'k2', 1, { nested: { count: 2 } });

    // Touch k1 so k2 becomes least-recently-used; mutate returned object to verify copy isolation
    const hit1 = cache.get(scopeA, 'docs', 'k1');
    assert.deepEqual(hit1, { id: 'k1', revision: 1, value: { nested: { count: 1 } } });
    hit1.value.nested.count = 999;
    assert.equal(cache.get(scopeA, 'docs', 'k1').value.nested.count, 1);

    // Inserting k3 evicts k2 (LRU), keeping k1 and k3
    cache.set(scopeA, 'docs', 'k3', 1, { nested: { count: 3 } });
    assert.equal(cache.get(scopeA, 'docs', 'k2'), null);
    assert.notEqual(cache.get(scopeA, 'docs', 'k1'), null);
    assert.notEqual(cache.get(scopeA, 'docs', 'k3'), null);
    assert.equal(cache.stats().evictions, 1);

    // Byte budget eviction + skipping oversized values
    const tiny = new RecordCache({ maxEntries: 100, maxBytes: 400 });
    tiny.set(scopeA, 'docs', 'a', 1, { data: 'x'.repeat(50) });
    tiny.set(scopeA, 'docs', 'b', 1, { data: 'y'.repeat(50) });
    assert.equal(tiny.stats().entries, 1);
    assert.equal(tiny.get(scopeA, 'docs', 'a'), null);
    assert.notEqual(tiny.get(scopeA, 'docs', 'b'), null);
    // Oversized entry (> maxBytes) is ignored without crashing
    tiny.set(scopeA, 'docs', 'huge', 1, { data: 'z'.repeat(500) });
    assert.equal(tiny.get(scopeA, 'docs', 'huge'), null);
  });

  it('supports getItem projection caching, applyBatch updates/deletes, and clearDomain', () => {
    const cache = new RecordCache();
    cache.set(scopeA, 'conversation-views', 'v1', 1, { items: { a: { n: 1 }, b: { n: 2 } } });
    cache.set(scopeA, 'events', 'ev1', 1, { kind: 'ping' });

    const selector = (value, key) => value.items[key] ?? null;
    const itemA = cache.getItem(scopeA, 'conversation-views', 'v1', selector, 'a');
    assert.deepEqual(itemA, { id: 'v1', revision: 1, value: { n: 1 } });
    itemA.value.n = 42;
    assert.deepEqual(cache.getItem(scopeA, 'conversation-views', 'v1', selector, 'a'), {
      id: 'v1',
      revision: 1,
      value: { n: 1 },
    });
    assert.equal(cache.stats().itemEntries, 1);

    // clearDomain('events') keeps main entries intact
    const removed = cache.clearDomain(agentStreamKey(scopeA, 'events'));
    assert.equal(removed, 1);
    assert.equal(cache.get(scopeA, 'events', 'ev1'), null);
    assert.notEqual(cache.get(scopeA, 'conversation-views', 'v1'), null);

    // applyBatch updates and deletes records
    cache.applyBatch({
      batchId: 'b-apply',
      streamKey: agentStreamKey(scopeA, 'main'),
      committedAt: '2026-12-05T00:00:00.000Z',
      mutations: [
        {
          op: 'record.put',
          scope: scopeA,
          streamDomain: 'main',
          collection: 'conversation-views',
          id: 'v1',
          revision: 2,
          value: { items: { a: { n: 2 } } },
        },
        {
          op: 'record.put',
          scope: scopeA,
          streamDomain: 'main',
          collection: 'conversation-views',
          id: 'v2',
          revision: 1,
          value: { ok: true },
        },
        {
          op: 'record.delete',
          scope: scopeA,
          streamDomain: 'main',
          collection: 'conversation-views',
          id: 'v2',
        },
      ],
    });
    assert.deepEqual(cache.get(scopeA, 'conversation-views', 'v1'), {
      id: 'v1',
      revision: 2,
      value: { items: { a: { n: 2 } } },
    });
    assert.equal(cache.get(scopeA, 'conversation-views', 'v2'), null);
  });

  it('routes PrimaryReadGateway in exclusive mode with zero duplicate DB reads and clears on switchPrimary', async () => {
    const store1 = new Map([['k1', { id: 'k1', revision: 1, value: { from: 'primary-1' } }]]);
    const store2 = new Map([['k1', { id: 'k1', revision: 2, value: { from: 'primary-2' } }]]);
    let dbReads = 0;

    const makeReader = (backing) => ({
      records: {
        async get(_scope, _col, id) {
          dbReads++;
          const rec = backing.get(id);
          return rec ? structuredClone(rec) : null;
        },
        async getRevision(_scope, _col, id) {
          return backing.get(id)?.revision ?? null;
        },
        async getMany(_scope, _col, ids) {
          dbReads++;
          return ids
            .map((id) => backing.get(id))
            .filter(Boolean)
            .map(structuredClone);
        },
      },
    });

    let currentReader = makeReader(store1);
    const gateway = new PrimaryReadGateway(() => currentReader, { exclusive: true });

    const r1 = await gateway.getRecord(scopeA, 'schedules', 'k1');
    const r2 = await gateway.getRecord(scopeA, 'schedules', 'k1');
    assert.deepEqual(r1, { id: 'k1', revision: 1, value: { from: 'primary-1' } });
    assert.deepEqual(r2, { id: 'k1', revision: 1, value: { from: 'primary-1' } });
    assert.equal(dbReads, 1, 'second read must hit RecordCache');
    assert.equal(await gateway.canReuseRecord(scopeA, 'schedules', 'k1', 1), true);
    assert.equal(await gateway.canReuseRecord(scopeA, 'schedules', 'k1', 2), false);

    // Switch primary and clear cache
    currentReader = makeReader(store2);
    gateway.clearCache();
    const r3 = await gateway.getRecord(scopeA, 'schedules', 'k1');
    assert.deepEqual(r3, { id: 'k1', revision: 2, value: { from: 'primary-2' } });
    assert.equal(dbReads, 2);
  });

  it('invalidates only affected streamKey on dataVersion change in non-exclusive mode', async () => {
    const dataVersions = new Map([
      [agentStreamKey(scopeA, 'main'), 1],
      [agentStreamKey(scopeB, 'main'), 1],
    ]);
    const backing = new Map([
      ['agent-a:k1', { id: 'k1', revision: 1, value: { v: 'a-v1' } }],
      ['agent-b:k1', { id: 'k1', revision: 1, value: { v: 'b-v1' } }],
    ]);
    let dbReads = 0;

    const reader = {
      async dataVersion(streamKey) {
        return dataVersions.get(streamKey) ?? 0;
      },
      records: {
        async get(scope, _col, id) {
          dbReads++;
          const rec = backing.get(`${scope.agentId}:${id}`);
          return rec ? structuredClone(rec) : null;
        },
        async getRevision(scope, _col, id) {
          return backing.get(`${scope.agentId}:${id}`)?.revision ?? null;
        },
        async getMany(scope, _col, ids) {
          dbReads++;
          return ids
            .map((id) => backing.get(`${scope.agentId}:${id}`))
            .filter(Boolean)
            .map(structuredClone);
        },
      },
    };

    const gateway = new PrimaryReadGateway(() => reader, { exclusive: false });

    // Initial cold reads populate both domains
    assert.deepEqual((await gateway.getRecord(scopeA, 'schedules', 'k1')).value, { v: 'a-v1' });
    assert.deepEqual((await gateway.getRecord(scopeB, 'schedules', 'k1')).value, { v: 'b-v1' });
    assert.equal(dbReads, 2);

    // Unchanged dataVersion serves from cache (zero DB reads)
    assert.deepEqual((await gateway.getRecord(scopeA, 'schedules', 'k1')).value, { v: 'a-v1' });
    assert.deepEqual((await gateway.getRecord(scopeB, 'schedules', 'k1')).value, { v: 'b-v1' });
    assert.equal(dbReads, 2);

    // External process updates scopeA only -> dataVersion(scopeA:main) advances
    backing.set('agent-a:k1', { id: 'k1', revision: 2, value: { v: 'a-v2-external' } });
    dataVersions.set(agentStreamKey(scopeA, 'main'), 2);

    // scopeB still hits cache; scopeA invalidates and re-reads
    assert.deepEqual((await gateway.getRecord(scopeB, 'schedules', 'k1')).value, { v: 'b-v1' });
    assert.equal(dbReads, 2);
    assert.deepEqual((await gateway.getRecord(scopeA, 'schedules', 'k1')).value, {
      v: 'a-v2-external',
    });
    assert.equal(dbReads, 3);
    // Subsequent read on scopeA hits cache again under dataVersion=2
    assert.deepEqual((await gateway.getRecord(scopeA, 'schedules', 'k1')).value, {
      v: 'a-v2-external',
    });
    assert.equal(dbReads, 3);
  });

  for (const exclusive of [true, false]) {
    it(`keeps in-flight reads scoped when the caller reuses its context (exclusive=${exclusive})`, async () => {
      const row = (scope, id) => ({
        id,
        revision: scope.agentId === scopeA.agentId ? 1 : 2,
        value: { owner: scope.agentId },
      });
      const reader = {
        dataVersion: async () => 1,
        records: {
          get: async (scope, _collection, id) => row(scope, id),
          getMany: async (scope, _collection, ids) => ids.map((id) => row(scope, id)),
          getRevision: async (scope, _collection, id) => row(scope, id).revision,
        },
      };
      const gateway = new PrimaryReadGateway(() => reader, { exclusive });
      const scope = { ...scopeA };
      const pending = Promise.all([
        gateway.getRecord(scope, 'docs', 'record'),
        gateway.getRecordItem(scope, 'docs', 'item', (value, key) => value[key], 'owner'),
        gateway.getManyRecords(scope, 'docs', ['batch']),
        gateway.canReuseRecord(scope, 'docs', 'revision', 1),
      ]);
      Object.assign(scope, scopeB);
      const [record, item, batch, reusable] = await pending;
      assert.deepEqual(record, row(scopeA, 'record'));
      assert.equal(item.value, scopeA.agentId);
      assert.deepEqual(batch, [row(scopeA, 'batch')]);
      assert.equal(reusable, true);
      for (const id of ['record', 'item', 'batch']) {
        assert.deepEqual(await gateway.getRecord(scope, 'docs', id), row(scopeB, id));
      }
    });
  }

  it('fences late async reads from overwriting newer cached writes or post-switchPrimary cache', async () => {
    let releaseGet;
    const getGate = new Promise((resolve) => {
      releaseGet = resolve;
    });
    let releaseGetMany;
    const getManyGate = new Promise((resolve) => {
      releaseGetMany = resolve;
    });

    const backing = new Map([
      ['k1', { id: 'k1', revision: 1, value: { v: 'stale-1', items: { a: 1 } } }],
      ['k2', { id: 'k2', revision: 1, value: { v: 'stale-2' } }],
    ]);

    const reader = {
      records: {
        async get(_scope, _col, id) {
          await getGate;
          return structuredClone(backing.get(id) ?? null);
        },
        async getRevision(_scope, _col, id) {
          return backing.get(id)?.revision ?? null;
        },
        async getMany(_scope, _col, ids) {
          await getManyGate;
          return ids
            .map((id) => backing.get(id))
            .filter(Boolean)
            .map((item) => structuredClone(item));
        },
      },
    };

    const gateway = new PrimaryReadGateway(() => reader, { exclusive: true });

    // Start slow getRecord, getRecordItem, and getManyRecords before concurrent write arrives.
    const slowGet = gateway.getRecord(scopeA, 'docs', 'k1');
    const slowGetItem = gateway.getRecordItem(scopeA, 'docs', 'k1', (val, k) => val.items[k], 'a');
    const slowGetMany = gateway.getManyRecords(scopeA, 'docs', ['k2']);

    // Concurrent newer commit updates k1 to rev 2 while slow reads are in flight.
    gateway.applyBatch({
      batchId: 'b-newer',
      streamKey: agentStreamKey(scopeA, 'main'),
      committedAt: '2026-12-05T00:00:00.000Z',
      mutations: [
        {
          op: 'record.put',
          scope: scopeA,
          streamDomain: 'main',
          collection: 'docs',
          id: 'k1',
          revision: 2,
          value: { v: 'fresh-2', items: { a: 2 } },
        },
      ],
    });

    releaseGet();
    const [resGet, resGetItem] = await Promise.all([slowGet, slowGetItem]);
    assert.equal(resGet.revision, 1);
    assert.equal(resGetItem.value, 1);

    // RecordCache MUST still hold fresh rev 2, NOT overwritten by late rev 1!
    assert.deepEqual(gateway.cache.get(scopeA, 'docs', 'k1'), {
      id: 'k1',
      revision: 2,
      value: { v: 'fresh-2', items: { a: 2 } },
    });

    // Primary switch clears cache while slowGetMany is still in flight.
    gateway.clearCache();
    releaseGetMany();
    const resMany = await slowGetMany;
    assert.equal(resMany.length, 1);
    assert.equal(gateway.cache.get(scopeA, 'docs', 'k2'), null);
  });
});
