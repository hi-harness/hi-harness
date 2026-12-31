import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import type { ChannelSettings } from '@hi-harness/contracts';
import { watchChannelSettings } from './channel-settings-poll.js';

function fixture(t: TestContext, initial = 'visible') {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const page = Object.assign(new EventTarget(), { visibilityState: initial });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: page });
  const requests: { resolve: (value: ChannelSettings) => void; reject: (error: Error) => void }[] =
    [];
  const seen: (string | undefined)[] = [];
  const stop = watchChannelSettings(
    () => new Promise<ChannelSettings>((resolve, reject) => requests.push({ resolve, reject })),
    (settings) => seen.push(settings?.listener),
  );
  t.after(() => {
    stop();
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  return {
    requests,
    seen,
    stop,
    show(visible: boolean) {
      page.visibilityState = visible ? 'visible' : 'hidden';
      page.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

test('a slow settings read can finish before the next poll and failures are retried', async (t) => {
  const { requests, seen } = fixture(t);
  t.mock.timers.tick(6500);
  assert.equal(requests.length, 1);
  requests[0]!.resolve({ subscriptions: [], listener: 'waiting' });
  await settle();
  assert.deepEqual(seen, ['waiting']);
  t.mock.timers.tick(4999);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  requests[1]!.reject(new Error('offline'));
  await settle();
  assert.deepEqual(seen, ['waiting', undefined]);
  t.mock.timers.tick(5000);
  requests[2]!.resolve({ subscriptions: [], listener: 'receiving' });
  await settle();
  assert.deepEqual(seen, ['waiting', undefined, 'receiving']);
});

test('hidden details stay idle and refresh immediately on return', async (t) => {
  const { requests, seen, show, stop } = fixture(t, 'hidden');
  t.mock.timers.tick(60000);
  assert.equal(requests.length, 0);
  show(true);
  requests[0]!.resolve({ subscriptions: [], listener: 'idle' });
  await settle();
  show(false);
  t.mock.timers.tick(60000);
  assert.equal(requests.length, 1);
  show(true);
  assert.equal(requests.length, 2);
  stop();
  requests[1]!.reject(new Error('abandoned'));
  await settle();
  show(false);
  show(true);
  t.mock.timers.tick(60000);
  assert.deepEqual(seen, ['idle']);
  assert.equal(requests.length, 2);
});

test('returning during a read coalesces refreshes and discards the stale result', async (t) => {
  const { requests, seen, show } = fixture(t);
  for (let i = 0; i < 3; i++) {
    show(false);
    show(true);
  }
  assert.equal(requests.length, 1);
  requests[0]!.resolve({ subscriptions: [], listener: 'waiting' });
  await settle();
  assert.deepEqual(seen, []);
  assert.equal(requests.length, 2);
  requests[1]!.resolve({ subscriptions: [], listener: 'receiving' });
  await settle();
  assert.deepEqual(seen, ['receiving']);
});

test('a read that fails while hidden stays quiet until the detail becomes visible', async (t) => {
  const { requests, seen, show } = fixture(t);
  show(false);
  requests[0]!.reject(new Error('offline'));
  await settle();
  t.mock.timers.tick(60000);
  assert.deepEqual(seen, []);
  assert.equal(requests.length, 1);
  show(true);
  requests[1]!.resolve({ subscriptions: [], listener: 'waiting' });
  await settle();
  assert.deepEqual(seen, ['waiting']);
  assert.equal(requests.length, 2);
});
