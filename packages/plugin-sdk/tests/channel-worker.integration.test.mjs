import assert from 'node:assert/strict';
import test from 'node:test';
import { createChannelWorker } from '@hi-harness/plugin-sdk/channel-worker';

const entry = import.meta.resolve('@hi-harness/plugin-sdk/channel-worker');
const url = new URL(
  'data:text/javascript,' +
    encodeURIComponent(`
      import { serveChannelWorker } from '${entry}';
      serveChannelWorker(async (input, ctx) => { await ctx.commit(input); });
    `),
);

function clock(t) {
  let now = 0;
  let ticks = 0;
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (callback, delay) =>
    interval(() => {
      ticks++;
      callback();
    }, delay),
  );
  t.mock.method(performance, 'now', () => now);
  return (ms) => {
    const before = ticks;
    now += ms;
    t.mock.timers.tick(ms);
    return ticks - before;
  };
}

const context = () => ({ groupId: 'inbox', signal: new AbortController().signal, progress() {} });

test('a channel worker sleeps between background runs and watches overlapping work', async (t) => {
  const advance = clock(t);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const worker = createChannelWorker({
    url,
    async commit(input) {
      if (input === 'slow') {
        started.resolve();
        await pending.promise;
      }
    },
  });
  t.after(() => worker.close());
  assert.equal(advance(30_000), 0);
  const slow = worker.run('slow', context());
  await started.promise;
  await worker.run('quick', context());
  assert.equal(advance(1000), 1);
  pending.resolve();
  await slow;
  assert.equal(advance(30_000), 0);
  await worker.run('again', context());
  assert.equal(advance(30_000), 0);
});

test('a missed channel poll still starts without checking every idle second', async (t) => {
  const advance = clock(t);
  const timeout = globalThis.setTimeout;
  let scheduled;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const timer = timeout(callback, delay, ...args);
    if (delay === 60_000) scheduled = timer;
    return timer;
  });
  const inputs = [];
  const worker = createChannelWorker({
    url,
    async commit(input) {
      inputs.push(input);
    },
  });
  t.after(() => worker.close());
  let sequence = 0;
  worker.start(
    { intervalMs: 60_000, timing: 'after-completion', input: () => ++sequence },
    context(),
  );
  await worker.sync();
  assert.ok(scheduled);
  clearTimeout(scheduled);
  assert.equal(advance(59_000), 0);
  assert.equal(sequence, 1);
  for (let index = 0; index < 8; index++) {
    await worker.run('background', context());
    advance(250);
  }
  assert.equal(sequence, 2);
  const attempt = worker.sync();
  assert.equal(worker.sync(), attempt);
  await attempt;
  assert.deepEqual(inputs, [1, ...Array(8).fill('background'), 2]);
  await worker.close();
  assert.equal(advance(120_000), 0);
  assert.equal(sequence, 2);
});

test('a stuck commit stays under the watchdog until the thread is replaced', async (t) => {
  const advance = clock(t);
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const states = [];
  const worker = createChannelWorker({
    url,
    timeoutMs: 1000,
    reportSyncStatus(status) {
      states.push(status.state);
    },
    async commit(input) {
      if (input === 'stuck') {
        started.resolve();
        await pending.promise;
      }
    },
  });
  t.after(async () => {
    pending.resolve();
    await worker.close();
  });
  const failure = assert.rejects(worker.run('stuck', context()), /deadline_exceeded/);
  await started.promise;
  advance(1000);
  assert.equal(states.at(-1), 'stalled');
  advance(4999);
  assert.ok(!states.includes('cancel_stuck'));
  advance(1);
  await failure;
  assert.ok(states.includes('cancel_stuck'));
  await worker.run('recovered', context());
  assert.equal(states.at(-1), 'succeeded');
  assert.equal(advance(30_000), 0);
});
