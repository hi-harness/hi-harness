import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import type { DesktopEmbeddingStatus } from '@hi-harness/contracts';
import { watchEmbeddingProgress } from './embedding-progress.js';

const idle: DesktopEmbeddingStatus = {
  active: 'keyword',
  selected: 'keyword',
  localAvailable: true,
  localReady: false,
  localDownloadBytes: 100,
  accountAvailable: true,
  configuredAvailable: false,
  restartRequired: false,
};
const downloading: DesktopEmbeddingStatus = {
  ...idle,
  selected: 'local',
  download: { state: 'downloading', bytes: 20 },
};

function requests<T>() {
  const calls: { resolve: (value: T) => void; reject: (error: Error) => void }[] = [];
  return {
    calls,
    read: () => new Promise<T>((resolve, reject) => calls.push({ resolve, reject })),
  };
}

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: page });
  const settings = requests<DesktopEmbeddingStatus | null>();
  const index = requests<boolean>();
  const results: (DesktopEmbeddingStatus | null | 'error')[] = [];
  const states: boolean[] = [];
  const watch = watchEmbeddingProgress({
    settings: settings.read,
    rebuilding: index.read,
    onSettings: (value) => results.push(value),
    onError: () => results.push('error'),
    onRebuilding: (value) => states.push(value),
  });
  t.after(() => {
    watch.stop();
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  return {
    watch,
    results,
    states,
    reads: settings.calls,
    checks: index.calls,
    show(visible: boolean) {
      page.visibilityState = visible ? 'visible' : 'hidden';
      page.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

test('download progress does not supersede a slow index check', async (t) => {
  const { reads, checks, states, results } = fixture(t);
  reads[0]!.resolve(downloading);
  await settle();
  t.mock.timers.tick(6200);
  assert.equal(reads.length, 2);
  assert.equal(checks.length, 1);
  checks[0]!.resolve(true);
  await settle();
  assert.deepEqual(states, [true]);
  t.mock.timers.tick(2000);
  assert.equal(checks.length, 2);
  reads[1]!.resolve(idle);
  await settle();
  checks[1]!.resolve(true);
  await settle();
  checks[2]!.resolve(false);
  await settle();
  t.mock.timers.tick(60000);
  assert.equal(checks.length, 3);
  assert.equal(reads.length, 2);
  assert.deepEqual(states, [true, false]);
  assert.deepEqual(results, [downloading, idle]);
});

test('hidden reads are discarded, a return refreshes both, and closing releases retries', async (t) => {
  const { reads, checks, results, states, show, watch } = fixture(t);
  show(false);
  reads[0]!.resolve(downloading);
  checks[0]!.resolve(true);
  await settle();
  watch.refresh();
  t.mock.timers.tick(60000);
  assert.equal(reads.length, 1);
  assert.equal(checks.length, 1);
  show(true);
  reads[1]!.resolve(downloading);
  checks[1]!.resolve(true);
  await settle();
  show(false);
  t.mock.timers.tick(60000);
  assert.equal(reads.length, 2);
  assert.equal(checks.length, 2);
  show(true);
  watch.stop();
  reads[2]!.reject(new Error('offline'));
  checks[2]!.resolve(false);
  await settle();
  show(false);
  show(true);
  t.mock.timers.tick(60000);
  assert.equal(reads.length, 3);
  assert.equal(checks.length, 3);
  assert.deepEqual(results, [downloading]);
  assert.deepEqual(states, [true]);
});

test('a mode change rejects earlier results and ends download retries even if the next read fails', async (t) => {
  const { reads, checks, results, states, watch } = fixture(t);
  reads[0]!.resolve(downloading);
  await settle();
  t.mock.timers.tick(1000);
  watch.beginWrite();
  watch.refresh();
  checks[0]!.resolve(true);
  await settle();
  assert.deepEqual(states, []);
  watch.endWrite({ ...idle, selected: 'account', active: 'account' });
  reads[1]!.resolve(downloading);
  await settle();
  reads[2]!.reject(new Error('temporary'));
  checks[1]!.resolve(false);
  await settle();
  t.mock.timers.tick(60000);
  assert.deepEqual(results, [downloading, 'error']);
  assert.deepEqual(states, [false]);
  assert.equal(reads.length, 3);
});

test('an interrupted download read retries after an unsuccessful write until the route disappears', async (t) => {
  const { reads, results, watch } = fixture(t);
  reads[0]!.resolve(downloading);
  await settle();
  watch.beginWrite();
  t.mock.timers.tick(60000);
  assert.equal(reads.length, 1);
  watch.endWrite();
  reads[1]!.reject(new Error('offline'));
  await settle();
  t.mock.timers.tick(1000);
  reads[2]!.resolve(null);
  await settle();
  t.mock.timers.tick(60000);
  assert.equal(reads.length, 3);
  assert.deepEqual(results, [downloading, 'error', null]);
});

const local: DesktopEmbeddingStatus = {
  ...idle,
  active: 'local',
  selected: 'local',
  localReady: true,
};

for (const early of ['settings', 'index']) {
  for (const result of ['ready', 'unavailable']) {
    test(`opening a local index rechecks ${result} once with ${early} first`, async (t) => {
      const { reads, checks, states } = fixture(t);
      if (early === 'settings') {
        reads[0]!.resolve(local);
        await settle();
        assert.equal(checks.length, 1);
      }
      if (result === 'ready') checks[0]!.resolve(false);
      else checks[0]!.reject(new Error('unavailable'));
      await settle();
      if (early === 'index') {
        assert.equal(checks.length, 1);
        reads[0]!.resolve(local);
        await settle();
      }
      assert.equal(checks.length, 2);
      checks[1]!.resolve(true);
      await settle();
      assert.equal(states.at(-1), true);
      t.mock.timers.tick(2000);
      checks[2]!.resolve(false);
      await settle();
      t.mock.timers.tick(60000);
      assert.equal(checks.length, 3);
      assert.equal(states.at(-1), false);
    });
  }
}

test('a missing settings route does not initiate another index check', async (t) => {
  const { reads, checks } = fixture(t);
  checks[0]!.reject(new Error('unavailable'));
  reads[0]!.resolve(null);
  await settle();
  t.mock.timers.tick(60000);
  assert.equal(reads.length, 1);
  assert.equal(checks.length, 1);
});

test('two unsuccessful opening probes leave the page idle', async (t) => {
  const { reads, checks } = fixture(t);
  reads[0]!.resolve(local);
  checks[0]!.reject(new Error('unavailable'));
  await settle();
  assert.equal(checks.length, 2);
  checks[1]!.reject(new Error('unavailable'));
  await settle();
  t.mock.timers.tick(60000);
  assert.equal(checks.length, 2);
});

test('consecutive settings failures suspend download polling until the user returns', async (t) => {
  const { reads, results, show } = fixture(t);
  reads[0]!.resolve(downloading);
  await settle();
  for (let i = 1; i <= 2; i++) {
    t.mock.timers.tick(1000);
    reads[i]!.reject(new Error('unavailable'));
    await settle();
  }
  t.mock.timers.tick(60000);
  assert.equal(reads.length, 3);
  assert.deepEqual(results, [downloading, 'error', 'error']);
  show(false);
  show(true);
  assert.equal(reads.length, 4);
});

test('a visible rebuild backs off through an outage and resumes its normal cadence', async (t) => {
  const { reads, checks, states } = fixture(t);
  reads[0]!.resolve(local);
  checks[0]!.resolve(true);
  await settle();
  t.mock.timers.tick(2000);
  for (const delay of [2000, 4000, 8000, 16000, 30000, 30000]) {
    const count = checks.length;
    checks.at(-1)!.reject(new Error('unavailable'));
    await settle();
    t.mock.timers.tick(delay - 1);
    assert.equal(checks.length, count);
    t.mock.timers.tick(1);
    assert.equal(checks.length, count + 1);
  }
  assert.deepEqual(states, [true]);
  checks.at(-1)!.resolve(true);
  await settle();
  t.mock.timers.tick(2000);
  checks.at(-1)!.resolve(false);
  await settle();
  t.mock.timers.tick(60000);
  assert.deepEqual(states, [true, true, false]);
  assert.equal(checks.length, 9);
  assert.equal(reads.length, 1);
});

test('hiding cancels a rebuild retry and returning checks immediately', async (t) => {
  const { reads, checks, states, show } = fixture(t);
  reads[0]!.resolve(local);
  checks[0]!.resolve(true);
  await settle();
  for (let i = 1; i <= 2; i++) {
    t.mock.timers.tick(2000);
    checks[i]!.reject(new Error('unavailable'));
    await settle();
  }
  show(false);
  t.mock.timers.tick(60000);
  assert.equal(checks.length, 3);
  show(true);
  assert.equal(checks.length, 4);
  checks[3]!.resolve(false);
  await settle();
  t.mock.timers.tick(60000);
  assert.deepEqual(states, [true, false]);
  assert.equal(checks.length, 4);
});
