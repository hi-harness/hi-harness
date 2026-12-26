import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ChannelError } from '../../packages/contracts/dist/index.js';
import { createChannelHost } from '../../packages/channel-host/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';

test('default and saved connections recover from temporary startup failure on a timer and after restart', async (t) => {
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
    ['saved', 'unavailable'],
    ['saved-restart', 'unavailable'],
    ['unsigned', 'unavailable'],
    ['unreadable', 'unavailable'],
    ['recover', 'unavailable'],
    ['restart', 'unavailable'],
    ['paused', 'unavailable'],
    ['saved-paused', 'unavailable'],
    ['expired', 'unavailable'],
    ['denied', 'insufficient_scope'],
    ['uncertain', 'unknown_outcome'],
  ]);
  const connectionIds = [...failures.keys()];
  const optional = ['saved', 'saved-restart', 'unsigned', 'unreadable', 'saved-paused'];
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
        enabledByDefault: !optional.includes(connectionId),
        async hasSavedAccount() {
          if (connectionId === 'unreadable') throw new Error('Invalid binding');
          return connectionId.startsWith('saved');
        },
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
  for (const id of optional) {
    assert.equal(attempts.has(id), false);
    await assert.rejects(host.connect(context, id), { code: 'unavailable' });
  }
  failures.delete('saved');
  assert.equal((await connection('recover')).lastError, 'unavailable');
  await host.disconnect(context, 'paused');
  await host.disconnect(context, 'saved-paused');
  failures.delete('recover');
  failures.set('expired', 'unauthorized');
  t.mock.timers.tick(15_000);
  await waitFor('recover', 'connected', 2);
  await waitFor('saved', 'connected', 2);
  await waitFor('saved-restart', 'disconnected', 2);
  await host.disconnect(context, 'saved');
  await waitFor('expired', 'reauthorization_required', 2);
  await waitFor('restart', 'disconnected', 2);
  assert.equal(attempts.get('paused'), 1);
  assert.equal(attempts.get('saved-paused'), 1);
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
  const savedAttempts = attempts.get('saved-restart');
  failures.delete('saved-restart');
  failures.delete('restart');
  host = makeHost();
  await host.restore(context);
  await waitFor('restart', 'connected', attemptCount + 1);
  await waitFor('saved-restart', 'connected', savedAttempts + 1);
  assert.equal(attempts.get('saved'), 2);
  assert.equal(attempts.get('unsigned'), 1);
  assert.equal(attempts.get('unreadable'), 1);
  assert.equal(attempts.get('paused'), 1);
  assert.equal(attempts.get('saved-paused'), 1);
  assert.equal(attempts.get('expired'), 2);
  assert.equal(attempts.get('denied'), 1);
  assert.equal(attempts.get('uncertain'), 1);
  assert.equal(authorizations, 0);
});
