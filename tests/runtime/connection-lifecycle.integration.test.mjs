import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ChannelError } from '../../packages/contracts/dist/index.js';
import { createChannelHost } from '../../packages/channel-host/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';

test('default connections recover from temporary startup failure on a timer and after restart', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const directory = await mkdtemp(join(tmpdir(), 'hh-channel-start-retry-'));
  const storage = await openSqliteStorage({ dataRoot: directory });
  const context = {
    principalId: 'account',
    scope: { tenantId: 'test', accountId: 'account', agentId: 'pa' },
    requestId: 'recovery',
    traceId: 'recovery',
  };
  const failures = new Map([
    ['recover', 'unavailable'],
    ['restart', 'unavailable'],
    ['paused', 'unavailable'],
    ['expired', 'unavailable'],
    ['denied', 'insufficient_scope'],
    ['uncertain', 'unknown_outcome'],
  ]);
  const connectionIds = [...failures.keys()];
  const attempts = new Map();
  let authorizations = 0;
  const makeHost = () =>
    createChannelHost({
      storage,
      async ingest() {
        throw new Error('Unexpected event');
      },
      channels: connectionIds.map((connectionId) => ({
        connectionId,
        enabledByDefault: true,
        authorization: {
          async begin() {
            authorizations++;
            throw new Error('Unexpected browser authorization');
          },
        },
        plugin: {
          manifest: {
            id: connectionId,
            kind: 'channel',
            version: '1.0.0',
            contractVersion: 1,
            implementation: 'implemented',
          },
          async create() {
            return {
              capabilities: () => ({ ingress: [], outbound: false, resumable: true }),
              async start() {
                attempts.set(connectionId, (attempts.get(connectionId) ?? 0) + 1);
                const failure = failures.get(connectionId);
                if (failure) throw new ChannelError(failure);
              },
              async stop() {},
            };
          },
        },
      })),
    });
  let host = makeHost();
  t.after(async () => {
    await host.close();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const connection = async (id) =>
    (await host.list(context)).find((item) => item.connectionId === id);
  async function waitFor(id, state, attemptCount) {
    for (let i = 0; i < 100; i++) {
      const current = await connection(id);
      if (current?.state === state && attempts.get(id) === attemptCount) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal((await connection(id))?.state, state, id);
    assert.equal(attempts.get(id), attemptCount, id);
  }

  await host.restore(context);
  assert.equal((await connection('recover')).lastError, 'unavailable');
  await host.disconnect(context, 'paused');
  failures.delete('recover');
  failures.set('expired', 'unauthorized');
  t.mock.timers.tick(15_000);
  await waitFor('recover', 'connected', 2);
  await waitFor('expired', 'reauthorization_required', 2);
  await waitFor('restart', 'disconnected', 2);
  assert.equal(attempts.get('paused'), 1);
  assert.equal(attempts.get('denied'), 1);
  assert.equal(attempts.get('uncertain'), 1);
  assert.equal(authorizations, 0);

  let attemptCount = 2;
  for (const delay of [30_000, 60_000, 120_000, 120_000]) {
    t.mock.timers.tick(delay - 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(attempts.get('restart'), attemptCount);
    t.mock.timers.tick(1);
    await waitFor('restart', 'disconnected', ++attemptCount);
  }

  await assert.rejects(host.connect(context, 'restart'), { code: 'unavailable' });
  attemptCount++;
  t.mock.timers.tick(15_000);
  await waitFor('restart', 'disconnected', ++attemptCount);

  await host.close();
  t.mock.timers.tick(120_000);
  assert.equal(attempts.get('restart'), attemptCount);
  failures.delete('restart');
  host = makeHost();
  await host.restore(context);
  await waitFor('restart', 'connected', attemptCount + 1);
  assert.equal(attempts.get('paused'), 1);
  assert.equal(attempts.get('expired'), 2);
  assert.equal(attempts.get('denied'), 1);
  assert.equal(attempts.get('uncertain'), 1);
  assert.equal(authorizations, 0);
});

test('the channel watchdog runs only while sync groups need it', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'channel-watchdog-'));
  const storage = await openSqliteStorage({ dataRoot: directory });
  const context = {
    principalId: 'account',
    scope: { tenantId: 'test', accountId: 'account', agentId: 'pa' },
    requestId: 'watchdog',
    traceId: 'watchdog',
  };
  const active = new Set();
  const { setInterval, clearInterval } = globalThis;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    const handle = setInterval(fn, ms, ...args);
    if (ms === 1000) active.add(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', (handle) => {
    active.delete(handle);
    clearInterval(handle);
  });
  const runs = new Map();
  const host = createChannelHost({
    storage,
    channels: [
      {
        connectionId: 'source',
        pollingGroups: ['inbox', 'calendar'].map((id) => ({
          id,
          intervalMs: 60_000,
          timeoutMs: 30_000,
        })),
        plugin: {
          manifest: {
            id: 'source',
            kind: 'channel',
            version: '1.0.0',
            contractVersion: 1,
            implementation: 'implemented',
          },
          async create() {
            return {
              capabilities: () => ({ ingress: [], outbound: false, resumable: true }),
              async start() {},
              async stop() {},
              sync({ groupId, signal }) {
                const task = Promise.withResolvers();
                runs.set(groupId, task);
                signal.addEventListener('abort', () => task.reject(signal.reason), { once: true });
                return task.promise;
              },
            };
          },
        },
      },
    ],
    async ingest() {
      throw new Error('Unexpected event');
    },
  });
  t.after(async () => {
    for (const run of runs.values()) run.resolve();
    await host.close();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  await host.connect(context, 'source');
  assert.equal(active.size, 0);
  const inbox = host.sync(context, 'source', 'inbox');
  const calendar = host.sync(context, 'source', 'calendar');
  await t.waitFor(() => assert.equal(runs.size, 2));
  assert.equal(active.size, 1);
  const [timer] = active;
  assert.equal(timer.hasRef(), false);
  runs.get('calendar').resolve();
  await calendar;
  assert.ok(active.has(timer));
  runs.get('inbox').resolve();
  await inbox;
  assert.equal(active.size, 0);
  runs.clear();
  const retry = host.sync(context, 'source', 'inbox');
  await t.waitFor(() => assert.ok(runs.has('inbox')));
  assert.equal(active.size, 1);
  runs.get('inbox').reject(new Error('Unavailable'));
  await assert.rejects(retry, { code: 'unavailable' });
  assert.equal(active.size, 0);
});
