import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createExecutionService,
  createHarnessRuntime,
} from '../../packages/execution/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const context = {
  scope: { tenantId: 'fixture', accountId: 'test', agentId: 'pa' },
  principalId: 'alice',
  requestId: 'request',
  traceId: 'trace',
};
const owner = { kind: 'conversation', conversationId: 'main' };
const input = {
  owner,
  idempotencyKey: 'one',
  runtimeProfileId: 'local',
  runtimeSessionId: 'session',
  context: {
    scope: context.scope,
    owner,
    contextId: 'ctx',
    checkpointVersion: 0,
    promptRef: { id: 'chat', version: '1.0.0' },
    instruction: 'Save the chart',
    sourceRefs: [],
    inputVersions: {},
    tokenBudget: 1000,
  },
};

async function fixture(t, overrides = {}, runTimeoutMs = 80) {
  const dataRoot = await testDirectory('deadline-');
  const storage = await openSqliteStorage({ dataRoot });
  const release = Promise.withResolvers();
  const events = [],
    calls = [],
    interrupts = [];
  const adapter = {
    async send({ runId, attemptId }) {
      const handle = {
        runId,
        attemptId,
        nativeSessionId: 'native-session',
        nativeRunId: 'native-run',
      };
      calls.push(handle);
      return handle;
    },
    async *observe(handle) {
      yield { type: 'started', sequence: 1, nativeRunId: handle.nativeRunId };
      await release.promise;
      yield { type: 'terminal', state: 'succeeded', sequence: 2, nativeRunId: handle.nativeRunId };
    },
    async interrupt(handle) {
      interrupts.push(handle);
      return { status: 'accepted' };
    },
    reconcile: async () => ({ state: 'unknown_outcome' }),
    ...overrides,
  };
  const options = {
    runTimeoutMs,
    storage,
    runtimes: { list: () => [{ profileId: 'local' }], acquire: async () => adapter },
    onEvent: async (_context, _owner, _id, event) => {
      events.push(event);
    },
  };
  const service = createExecutionService(options);
  t.after(async () => {
    release.resolve();
    await service.close();
    await storage.close();
  });
  return { dataRoot, options, adapter, service, events, calls, interrupts, release };
}

async function until(read) {
  const end = Date.now() + 2000;
  while (Date.now() < end) {
    const found = await read();
    if (found) return found;
    await sleep(5);
  }
  assert.fail('timed out waiting for run transition');
}

test('a late acquisition cannot dispatch after a preparation timeout', async (t) => {
  const { options, adapter, service, calls, events, release } = await fixture(t);
  options.runtimes.acquire = async () => {
    await release.promise;
    return adapter;
  };
  const { runId } = await service.submit(context, input);
  await until(async () => (await service.get(context, runId)).state === 'failed');
  release.resolve();
  await service.close();
  assert.equal(events.at(-1).failureReason, 'runtime_timeout');
  assert.equal(calls.length, 0);
  assert.equal(service.isIdle(), true);
});

test('an accepted interrupt is not a terminal receipt; concurrent readers reconcile one original run', async (t) => {
  const { adapter, service, calls, events, interrupts, release } = await fixture(t);
  const { runId } = await service.submit(context, input);
  await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
  assert.deepEqual(interrupts, calls);
  assert.equal(events.at(-1).failureReason, 'runtime_timeout');
  assert.equal(service.isIdle(), false);
  assert.equal((await service.submit(context, input)).runId, runId);
  await assert.rejects(service.reconcile({ ...context, principalId: 'bob' }, runId), /forbidden/);
  const inspections = [];
  adapter.reconcile = async (handle) => {
    inspections.push(handle);
    await sleep(10);
    return { state: 'succeeded', text: 'Saved once' };
  };
  const results = await Promise.all([
    service.reconcile(context, runId),
    service.reconcile(context, runId),
  ]);
  assert.deepEqual(
    results.map((r) => r.state),
    ['succeeded', 'succeeded'],
  );
  release.resolve();
  await service.close();
  assert.deepEqual(inspections, calls);
  assert.equal(calls.length, 1);
  assert.deepEqual(
    events.filter((e) => e.type === 'terminal').map((e) => e.state),
    ['unknown_outcome', 'succeeded'],
  );
  assert.deepEqual(
    events.filter((e) => e.type === 'text').map((e) => e.text),
    ['Saved once'],
  );
});

test('a late send receipt is cancelled and remains inspectable after reopening SQLite', async (t) => {
  const { dataRoot, options, adapter, service, calls, interrupts, release } = await fixture(t);
  // Shutdown happens before the native stream confirms the cancellation.
  const stream = Promise.withResolvers();
  const observing = Promise.withResolvers();
  adapter.observe = async function* ({ nativeRunId }) {
    observing.resolve();
    await stream.promise;
    yield { type: 'terminal', state: 'succeeded', nativeRunId, sequence: 1 };
  };
  const send = adapter.send;
  adapter.send = async (req) => {
    await release.promise;
    return send(req);
  };
  const { runId } = await service.submit(context, input);
  await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
  assert.equal(interrupts.length, 0);
  release.resolve();
  await observing.promise;
  assert.deepEqual(interrupts, calls);
  await service.close();
  await options.storage.close();
  stream.resolve();
  const storage = await openSqliteStorage({ dataRoot });
  const checked = [];
  adapter.reconcilePersisted = async (handle) => {
    checked.push(handle);
    return { state: 'cancelled' };
  };
  const reopened = createExecutionService({ ...options, storage });
  try {
    assert.equal((await reopened.reconcile(context, runId)).state, 'cancelled');
    assert.deepEqual(checked, calls);
    assert.equal((await reopened.submit(context, input)).state, 'cancelled');
    assert.equal(calls.length, 1);
  } finally {
    await reopened.close();
    await storage.close();
  }
});

test(
  'progress and approvals do not renew the budget; a stuck control request cannot freeze inspection',
  { timeout: 3000 },
  async (t) => {
    const { adapter, service, release, events, calls } = await fixture(t);
    adapter.observe = async function* ({ nativeRunId }) {
      yield { type: 'approval_required', sequence: 1, approvalRef: 'a', nativeRunId };
      for (let sequence = 2; sequence <= 200; sequence++) {
        await sleep(5);
        yield {
          type: 'text',
          text: 'pending',
          itemId: 'step',
          mode: 'replace',
          sequence,
          nativeRunId,
        };
      }
    };
    adapter.interrupt = async () => release.promise;
    adapter.reconcile = async () => release.promise;
    const { runId } = await service.submit(context, input);
    await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
    assert.equal(events.at(-1).failureReason, 'runtime_timeout');
    assert.ok(events.length < 201);
    assert.equal((await service.reconcile(context, runId)).state, 'unknown_outcome');
    assert.equal(calls.length, 1);
    await service.close();
    release.resolve({ state: 'cancelled' });
  },
);

test('a slow inspection finishes once without another poll', async (t) => {
  const { adapter, service, release, events, interrupts } = await fixture(t);
  let reads = 0;
  adapter.reconcile = async () => {
    reads++;
    return release.promise;
  };
  const { runId } = await service.submit(context, input);
  await until(() => interrupts.length);
  await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
  for (let i = 0; i < 3; i++)
    assert.equal((await service.reconcile(context, runId)).state, 'unknown_outcome');
  assert.equal(reads, 1);
  release.resolve({ state: 'succeeded', text: 'confirmed once' });
  await until(() => service.isIdle());
  assert.equal((await service.get(context, runId)).state, 'succeeded');
  assert.equal((await service.reconcile(context, runId)).state, 'succeeded');
  assert.equal(reads, 1);
  assert.equal(events.filter((e) => e.type === 'text').length, 1);
  assert.equal(service.isIdle(), true);
});

test('closing during acquisition cannot dispatch when the adapter becomes ready', async (t) => {
  const { options, adapter, service, calls, release } = await fixture(t);
  options.runtimes.acquire = async () => {
    await release.promise;
    return adapter;
  };
  await service.submit(context, input);
  const closing = service.close();
  release.resolve();
  await closing;
  assert.equal(calls.length, 0);
});

test(
  'terminal bookkeeping runs without blocking the host or changing the confirmed result',
  { timeout: 3000 },
  async (t) => {
    const { adapter, service, release, interrupts, events } = await fixture(t);
    const cleaning = Promise.withResolvers();
    adapter.observe = async function* ({ nativeRunId }) {
      yield { type: 'terminal', state: 'succeeded', sequence: 1, nativeRunId };
      cleaning.resolve();
      await release.promise;
      throw new Error('cleanup failed');
    };
    const { runId } = await service.submit(context, input);
    await cleaning.promise;
    assert.equal((await service.get(context, runId)).state, 'succeeded');
    assert.equal(service.isIdle(), true);
    await service.close();
    release.resolve();
    assert.deepEqual(interrupts, []);
    assert.equal(events.length, 1);
  },
);

test(
  'cancel stops waiting for acquisition and ignores a late adapter',
  { timeout: 3000 },
  async (t) => {
    const { options, adapter, service, calls, release } = await fixture(t, {}, 10_000);
    const started = Promise.withResolvers();
    options.runtimes.acquire = async () => {
      started.resolve();
      await release.promise;
      return adapter;
    };
    const { runId } = await service.submit(context, input);
    await started.promise;
    assert.equal((await service.cancel(context, runId)).state, 'cancelled');
    release.resolve();
    await service.close();
    assert.equal(calls.length, 0);
  },
);

test('closing drops a native reply that arrives after storage is closed', async (t) => {
  const { adapter, service, events, release, options } = await fixture(t);
  adapter.reconcile = async () => release.promise;
  const { runId } = await service.submit(context, input);
  await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
  let completion;
  await service.reconcile(context, runId, undefined, (pending) => {
    completion = pending;
  });
  assert.ok(completion);
  await service.close();
  await options.storage.close();
  release.resolve({ state: 'succeeded', text: 'too late' });
  assert.equal((await completion).state, 'unknown_outcome');
  assert.equal(events.at(-1).state, 'unknown_outcome');
});

test('the pending stream read can finish a partial reply after a fast unknown lookup', async (t) => {
  const { service, adapter, release, events, calls } = await fixture(t, {}, 200);
  let observations = 0;
  adapter.observe = async function* ({ nativeRunId }) {
    observations++;
    const text = { type: 'text', itemId: 'answer', mode: 'append', nativeRunId };
    yield { ...text, sequence: 1, text: 'Saved' };
    await release.promise;
    yield { ...text, sequence: 2, text: ' once' };
    yield { type: 'terminal', sequence: 3, nativeRunId, state: 'succeeded' };
  };
  const { runId } = await service.submit(context, input);
  await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
  let completion;
  await service.reconcile(context, runId, undefined, (pending) => {
    completion = pending;
  });
  release.resolve();
  await until(() => service.isIdle());
  assert.equal((await completion).state, 'succeeded');
  assert.equal(calls.length, 1);
  assert.equal(observations, 1);
  const replies = new Map();
  for (const event of events.filter((e) => e.type === 'text'))
    replies.set(
      event.itemId,
      (event.mode === 'append' ? (replies.get(event.itemId) ?? '') : '') + event.text,
    );
  assert.deepEqual([...replies.values()], ['Saved once']);
  assert.deepEqual(
    events.filter((e) => e.type === 'terminal').map((e) => e.state),
    ['unknown_outcome', 'succeeded'],
  );
});

test(
  'shutdown saves a late handle while the timeout write is draining',
  { timeout: 4000 },
  async (t) => {
    const { dataRoot, options, service, adapter, release, calls } = await fixture(t);
    const blocked = Promise.withResolvers();
    const drain = Promise.withResolvers();
    const send = adapter.send;
    adapter.send = async (request) => {
      await release.promise;
      return send(request);
    };
    options.onEvent = async (_ctx, _owner, _id, event) => {
      if (event.failureReason === 'runtime_timeout') {
        blocked.resolve();
        await drain.promise;
      }
    };
    const { runId } = await service.submit(context, input);
    await blocked.promise;
    const closing = service.close();
    release.resolve();
    try {
      await until(() => calls.length);
    } finally {
      drain.resolve();
    }
    await closing;
    await options.storage.close();
    const storage = await openSqliteStorage({ dataRoot });
    const checked = [];
    adapter.reconcilePersisted = async (handle) => {
      checked.push(handle);
      return { state: 'succeeded', text: 'saved' };
    };
    const after = createExecutionService({ ...options, storage });
    try {
      assert.equal((await after.reconcile(context, runId)).state, 'succeeded');
      assert.deepEqual(checked, calls);
      assert.equal((await after.submit(context, input)).runId, runId);
      assert.equal(calls.length, 1);
    } finally {
      await after.close();
      await storage.close();
    }
  },
);

test(
  'a status-only first check after reopening SQLite leaves the original reply recoverable',
  { timeout: 5000 },
  async (t) => {
    const { dataRoot, options, adapter, service, calls, events } = await fixture(t);
    const { runId } = await service.submit(context, input);
    await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
    await service.close();
    await options.storage.close();

    const checks = [];
    const final = Promise.withResolvers();
    adapter.reconcilePersisted = async (handle) => {
      checks.push(handle);
      if (checks.length === 1) return { state: 'succeeded' };
      if (checks.length === 2) return { state: 'succeeded', text: '  \n' };
      return final.promise;
    };
    async function reopen(check) {
      const storage = await openSqliteStorage({ dataRoot });
      const reopened = createExecutionService({ ...options, storage });
      try {
        await check(reopened);
      } finally {
        await reopened.close();
        await storage.close();
      }
    }
    await reopen(async (reopened) => {
      assert.equal((await reopened.reconcile(context, runId)).state, 'succeeded');
      assert.equal(await reopened.hasPendingReply(context, runId), true);
      assert.equal(reopened.isIdle(), true);
    });
    await reopen(async (reopened) => {
      assert.equal(await reopened.hasPendingReply(context, runId), true);
      await reopened.reconcile(context, runId);
      assert.equal(await reopened.hasPendingReply(context, runId), true);
      const readers = Array.from({ length: 8 }, () => reopened.reconcile(context, runId));
      await until(() => checks.length >= 3);
      final.resolve({ state: 'succeeded', text: 'Saved once' });
      await Promise.all(readers);
      await until(() => reopened.isIdle());
      assert.equal(await reopened.hasPendingReply(context, runId), false);
      await reopened.reconcile(context, runId);
      assert.equal((await reopened.submit(context, input)).runId, runId);
      assert.deepEqual(checks, [calls[0], calls[0], calls[0]]);
      assert.equal(calls.length, 1);
      assert.deepEqual(
        events.filter((e) => e.type === 'text').map((e) => e.text),
        ['Saved once'],
      );
      assert.deepEqual(
        events.filter((e) => e.type === 'terminal').map((e) => e.state),
        ['unknown_outcome', 'succeeded'],
      );
    });
  },
);

for (const first of ['stream', 'lookup']) {
  test(
    `timeout recovery keeps the final answer when ${first} reports success first`,
    { timeout: 4000 },
    async (t) => {
      const { service, adapter, release, events, calls } = await fixture(t);
      const buffered = Promise.withResolvers();
      const finish = Promise.withResolvers();
      const inspect = Promise.withResolvers();
      const reading = Promise.withResolvers();
      const ended = Promise.withResolvers();
      adapter.observe = async function* ({ nativeRunId }) {
        await release.promise;
        yield {
          type: 'text',
          itemId: 'answer',
          mode: 'replace',
          sequence: 1,
          nativeRunId,
          text: 'buffered',
        };
        buffered.resolve();
        await finish.promise;
        yield { type: 'terminal', sequence: 2, nativeRunId, state: 'succeeded' };
        ended.resolve();
      };
      adapter.reconcile = async (handle) => {
        reading.resolve(handle);
        return inspect.promise;
      };
      const { runId } = await service.submit(context, input);
      await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
      release.resolve();
      await buffered.promise;
      const poll = service.reconcile(context, runId);
      assert.deepEqual(await reading.promise, calls[0]);
      if (first === 'stream') {
        finish.resolve();
        await ended.promise;
        await sleep(10);
        inspect.resolve({ state: 'succeeded', text: 'complete native answer' });
      } else {
        inspect.resolve({ state: 'succeeded' });
        await poll;
        finish.resolve();
      }
      await poll;
      await until(() => service.isIdle());
      assert.deepEqual(
        events.filter((e) => e.type === 'text').map((e) => e.text),
        [first === 'stream' ? 'complete native answer' : 'buffered'],
      );
      assert.deepEqual(
        events.filter((e) => e.type === 'terminal').map((e) => e.state),
        ['unknown_outcome', 'succeeded'],
      );
      assert.equal(calls.length, 1);
    },
  );
}

test(
  'a full answer drains outstanding steering attempts once, ignoring stale receipts and drafts',
  { timeout: 5000 },
  async (t) => {
    const { service, adapter, release, calls, events } = await fixture(
      t,
      {
        steer: async () => ({ status: 'unknown' }),
        reconcile: async () => ({ state: 'succeeded', text: 'Confirmed' }),
      },
      400,
    );
    const started = Promise.withResolvers();
    const attempts = [
      { inputId: 'color', attemptId: 'current' },
      { inputId: 'style', attemptId: 'second' },
    ];
    const stopped = Promise.withResolvers();
    adapter.observe = async function* ({ nativeRunId }) {
      started.resolve();
      await release.promise;
      let sequence = 0;
      try {
        for (const ids of [{ inputId: 'color', attemptId: 'stale' }, ...attempts]) {
          yield {
            type: 'text',
            nativeRunId,
            sequence: ++sequence,
            itemId: 'old',
            mode: 'replace',
            text: 'Draft',
          };
          yield {
            type: 'steer_updated',
            nativeRunId,
            sequence: ++sequence,
            ...ids,
            receipt: { status: 'accepted' },
          };
        }
        throw new Error('unexpected extra read');
      } finally {
        stopped.resolve();
      }
    };
    const { runId } = await service.submit(context, input);
    await started.promise;
    for (const attempt of attempts) await service.steer(context, runId, 'Change', attempt);
    await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
    assert.equal((await service.reconcile(context, runId)).state, 'succeeded');
    release.resolve();
    await stopped.promise;
    await until(() => service.isIdle());
    assert.deepEqual(
      events.filter((e) => e.type === 'steer_updated').map((e) => e.attemptId),
      ['stale', 'current', 'second'],
    );
    assert.deepEqual(
      events.filter((e) => e.type === 'text').map((e) => e.text),
      ['Confirmed'],
    );
    assert.deepEqual(
      events.filter((e) => e.type === 'terminal').map((e) => e.state),
      ['unknown_outcome', 'succeeded'],
    );
    assert.equal(await service.hasPendingReply(context, runId), false);
    assert.equal(calls.length, 1);
  },
);

test(
  'a late steering receipt survives timeout and a disconnected observer checks the original handle',
  { timeout: 4000 },
  async (t) => {
    const { service, adapter, release, calls, events } = await fixture(t);
    const checked = [];
    adapter.observe = async function* ({ nativeRunId }) {
      await release.promise;
      yield {
        type: 'steer_updated',
        nativeRunId,
        sequence: 1,
        inputId: 'second',
        attemptId: 'steer-attempt',
        receipt: { status: 'accepted' },
      };
      throw new Error('stream disconnected');
    };
    adapter.reconcile = async (handle) => {
      checked.push(handle);
      return { state: 'cancelled' };
    };
    const { runId } = await service.submit(context, input);
    await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
    release.resolve();
    await until(() => service.isIdle());
    assert.deepEqual(checked, calls);
    assert.equal(calls.length, 1);
    assert.equal((await service.get(context, runId)).state, 'cancelled');
    assert.deepEqual(
      events
        .filter((e) => e.type === 'steer_updated')
        .map((e) => [e.inputId, e.attemptId, e.receipt.status]),
      [['second', 'steer-attempt', 'accepted']],
    );
  },
);

test('a transient lookup failure keeps the original late confirmation observable', async (t) => {
  const { service, adapter, release, calls } = await fixture(t);
  adapter.reconcile = async () => {
    throw new Error('temporarily offline');
  };
  adapter.observe = async function* ({ nativeRunId }) {
    await release.promise;
    yield { type: 'terminal', nativeRunId, sequence: 1, state: 'cancelled' };
  };
  const { runId } = await service.submit(context, input);
  await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
  let pending;
  const result = await service.reconcile(context, runId, undefined, (p) => {
    pending = p;
  });
  assert.equal(result.state, 'unknown_outcome');
  assert.ok(pending);
  release.resolve();
  await until(() => service.isIdle());
  assert.equal((await pending).state, 'cancelled');
  assert.equal(calls.length, 1);
});

test('a disconnected stream retries one failed read of its own handle without resending', async (t) => {
  const { service, adapter, release, calls, events } = await fixture(t);
  const checks = [];
  adapter.observe = async function* ({ nativeRunId }) {
    await release.promise;
    yield { type: 'terminal', nativeRunId, sequence: 1, state: 'unknown_outcome' };
  };
  adapter.reconcile = async (handle) => {
    checks.push(handle);
    if (checks.length === 1) throw new Error('temporary disconnect');
    return { state: 'succeeded', text: 'original answer' };
  };
  const { runId } = await service.submit(context, input);
  await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
  release.resolve();
  await until(() => service.isIdle());
  assert.equal(calls.length, 1);
  assert.deepEqual(checks, [calls[0], calls[0]]);
  assert.deepEqual(
    events.filter((e) => e.type === 'text').map((e) => e.text),
    ['original answer'],
  );
  assert.equal((await service.get(context, runId)).state, 'succeeded');
});

for (const prefix of ['', 'Saved ']) {
  test(
    `status-only success before the ${prefix ? 'remaining' : 'first'} text keeps the whole answer`,
    { timeout: 4000 },
    async (t) => {
      const { service, adapter, release, events, calls } = await fixture(t);
      const waiting = Promise.withResolvers();
      const tail = Promise.withResolvers();
      adapter.observe = async function* ({ nativeRunId }) {
        const part = { type: 'text', mode: 'append', itemId: 'answer', nativeRunId };
        await release.promise;
        if (prefix) yield { ...part, sequence: 1, text: prefix };
        waiting.resolve();
        await tail.promise;
        yield { ...part, sequence: 2, text: 'Saved once'.slice(prefix.length) };
        yield { type: 'terminal', sequence: 3, nativeRunId, state: 'succeeded' };
      };
      adapter.reconcile = async () => ({ state: 'succeeded' });
      const { runId } = await service.submit(context, input);
      await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
      release.resolve();
      await waiting.promise;
      assert.equal((await service.reconcile(context, runId)).state, 'succeeded');
      tail.resolve();
      await until(() => service.isIdle());
      assert.deepEqual(
        events.filter((e) => e.type === 'text').map((e) => e.text),
        ['Saved once'],
      );
      assert.deepEqual(
        events.filter((e) => e.type === 'terminal').map((e) => e.state),
        ['unknown_outcome', 'succeeded'],
      );
      assert.equal(calls.length, 1);
    },
  );
}

for (const stop of ['timeout', 'shutdown']) {
  test(
    `a stalled reply after status-only success flushes buffered text on ${stop}`,
    { timeout: 4000 },
    async (t) => {
      const { service, adapter, release, events } = await fixture(t);
      const waiting = Promise.withResolvers();
      const tail = Promise.withResolvers();
      const ended = Promise.withResolvers();
      adapter.observe = async function* ({ nativeRunId }) {
        const part = { type: 'text', mode: 'append', itemId: 'answer', nativeRunId };
        try {
          await release.promise;
          yield { ...part, sequence: 1, text: 'Saved' };
          waiting.resolve();
          await tail.promise;
          yield { ...part, sequence: 2, text: ' too late' };
        } finally {
          ended.resolve();
        }
      };
      adapter.reconcile = async () => ({ state: 'succeeded' });
      const { runId } = await service.submit(context, input);
      await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
      release.resolve();
      await waiting.promise;
      await service.reconcile(context, runId);
      assert.equal(service.isIdle(), false);
      if (stop === 'shutdown') await service.close();
      else await until(() => service.isIdle());
      assert.equal(service.isIdle(), true);
      tail.resolve();
      await ended.promise;
      assert.deepEqual(
        events.filter((e) => e.type === 'text').map((e) => e.text),
        ['Saved'],
      );
    },
  );
}

test(
  'failed reply writes survive reopening SQLite even without native history',
  { timeout: 5000 },
  async (t) => {
    const { service, adapter, release, events, calls, options, dataRoot } = await fixture(t);
    const consume = options.onEvent;
    const failures = [];
    options.onReplyError = (_context, run, error) => failures.push([run.runId, error.message]);
    options.onEvent = async (...args) => {
      if (args[3].type === 'text') throw new Error('write unavailable');
      await consume(...args);
    };
    adapter.observe = async function* ({ nativeRunId }) {
      await release.promise;
      yield {
        type: 'text',
        nativeRunId,
        itemId: 'first',
        mode: 'append',
        text: 'Saved once',
        sequence: 1,
      };
      yield { type: 'terminal', nativeRunId, sequence: 2, state: 'succeeded' };
    };
    adapter.reconcile = async () => ({ state: 'succeeded' });
    const { runId } = await service.submit(context, input);
    await until(async () => (await service.get(context, runId)).state === 'unknown_outcome');
    assert.equal((await service.reconcile(context, runId)).state, 'succeeded');
    release.resolve();
    await until(() => service.isIdle());
    assert.deepEqual(failures, [
      [runId, 'write unavailable'],
      [runId, 'write unavailable'],
    ]);
    await service.close();
    await options.storage.close();
    const storage = await openSqliteStorage({ dataRoot });
    const reopened = createExecutionService({ ...options, storage, onEvent: consume });
    try {
      await reopened.reconcile(context, runId);
      await reopened.reconcile(context, runId);
      assert.deepEqual(
        events.filter((e) => e.type === 'text').map((e) => e.text),
        ['Saved once'],
      );
      assert.deepEqual(
        events.filter((e) => e.type === 'terminal').map((e) => e.state),
        ['unknown_outcome', 'succeeded'],
      );
      assert.equal(calls.length, 1);
    } finally {
      await reopened.close();
      await storage.close();
    }
  },
);

function harnessFixture(overrides) {
  return createHarnessRuntime({
    context,
    profile: { profileId: 'codex', kind: 'codex', hostId: 'local' },
    extension: { tools: [] },
    product: {},
    activeToolNames: async () => [],
    bindSession() {},
    bindRun() {},
    harness: {
      describeCapabilities: async () => ({
        configuration: [],
        capabilities: {
          'session.updateModel': { status: 'unsupported' },
          'session.updateInstructions': { status: 'unsupported' },
          'turn.reconcile': { status: 'supported' },
          'turn.reconcilePersisted': { status: 'supported' },
        },
      }),
      subscribeSubagents: () => () => {},
      sessionVersion: () => undefined,
      describe: async () => ({ availability: 'ready', capabilities: { imageInput: true } }),
      createConversation: async () => ({ id: 'session', nativeId: 'native-session' }),
      ...overrides,
    },
  });
}

for (const retry of [false, true]) {
  test(
    `shutdown joins an in-flight session close (retry: ${retry})`,
    { timeout: 4000 },
    async () => {
      const gate = Promise.withResolvers();
      let calls = 0;
      const runtime = await harnessFixture({
        getSession: () => ({ outcomeUnknown: false }),
        async closeSession() {
          if (++calls === 1) await gate.promise;
        },
      });
      const session = await runtime.adapter.createSession({
        context: input.context,
        tools: [],
        sessionBindingId: 'sidechat',
      });
      const retiring = runtime.adapter.closeSession(session);
      const closing = runtime.close();
      await assert.rejects(
        runtime.adapter.closeSession({ ...session, nativeSessionId: 'wrong' }),
        /not_owned/,
      );
      if (retry) gate.reject(new Error('close failed'));
      else gate.resolve();
      const outcomes = await Promise.allSettled([retiring, closing]);
      assert.equal(calls, 1);
      assert.deepEqual(
        outcomes.map((r) => r.status),
        retry ? ['rejected', 'rejected'] : ['fulfilled', 'fulfilled'],
      );
      if (retry) {
        assert.equal(runtime.idle(), false);
        await runtime.close();
        assert.equal(calls, 2);
      }
      assert.equal(runtime.idle(), true);
    },
  );
}

test('persisted read can fill an empty cached success while the adapter remains live', async () => {
  const reads = [];
  const { adapter } = await harnessFixture({
    startRun(sessionId) {
      return {
        id: 'live',
        sessionId,
        accepted: Promise.resolve({ nativeRunId: 'native-run' }),
        result: Promise.resolve({ status: 'completed', nativeId: 'native-run', text: '' }),
      };
    },
    async reconcilePersisted(s, r) {
      reads.push([s, r]);
      return { status: 'completed', nativeId: r, text: 'FINAL' };
    },
  });
  const { runtimeSessionId } = await adapter.createSession({
    context: input.context,
    tools: [],
    sessionBindingId: 'binding',
  });
  const handle = await adapter.send({
    context: input.context,
    runtimeSessionId,
    runId: 'one',
    attemptId: 'a',
  });
  assert.equal((await adapter.reconcile(handle)).text, '');
  await assert.rejects(adapter.reconcilePersisted({ ...handle, attemptId: 'other' }), /not_owned/);
  assert.equal((await adapter.reconcilePersisted(handle)).text, 'FINAL');
  assert.deepEqual(reads, [['native-session', 'native-run']]);
});
