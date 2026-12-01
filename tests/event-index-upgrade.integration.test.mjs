import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readConfig, startRuntimeService } from '../apps/runtime-service/dist/index.js';
import { createGatewayClient, createMemoryClient } from '../packages/client-sdk/dist/index.js';
import { openSqliteStorage } from '../packages/storage/dist/index.js';

const context = {
  scope: { tenantId: 'local', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};
const names = ['records_inbox_target_time', 'records_inbox_event', 'records_delivery_target'];
async function fixture(t) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-event-index-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  return { dataRoot, deferEventQueueIndexes: true };
}

test('deferred indexes survive interruption and retry missing indexes even at current schema version', async (t) => {
  const options = await fixture(t);
  let storage = await openSqliteStorage(options);
  t.after(() => storage.close());
  assert.equal(storage.schemaVersion, 34);
  assert.equal(storage.eventQueueIndexesReady, false);
  await assert.rejects(
    storage.ensureEventQueueIndexes((completed) => {
      if (completed === 1) throw new Error('interrupted after commit');
    }),
    /interrupted/,
  );
  assert.equal(storage.eventQueueIndexesReady, false);
  await storage.close();
  storage = await openSqliteStorage(options);
  const present = await storage.runSqlite((db) =>
    db.prepare('SELECT name FROM sqlite_schema WHERE name IN (?,?,?)').all(...names),
  );
  assert.deepEqual(
    present.map((row) => row.name),
    [names[0]],
  );
  const progress = [];
  await Promise.all([
    storage.ensureEventQueueIndexes((completed, total) => progress.push([completed, total])),
    storage.ensureEventQueueIndexes(),
  ]);
  assert.deepEqual(progress, [
    [1, 3],
    [2, 3],
    [2, 3],
    [3, 3],
  ]);
  assert.equal(storage.eventQueueIndexesReady, true);
  await storage.ensureEventQueueIndexes(() => assert.fail('ready indexes must skip DDL/progress'));
});

test('DDL failure rolls back only its index and preserves event records and committed indexes', async (t) => {
  const storage = await openSqliteStorage(await fixture(t));
  t.after(() => storage.close());
  const event = {
    target: { type: 'goal_session', id: 'goal-1' },
    enqueuedAt: '2026-11-27T00:00:00Z',
    eventId: 'event-1',
    tag: 'message',
    body: 'preserve original event',
  };
  await storage.transaction(context, (tx) =>
    tx.put('event_inbox', { id: 'inbox-1', expectedRevision: null, value: event }),
  );
  const original = DatabaseSync.prototype.exec;
  const injected = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql.includes('CREATE INDEX IF NOT EXISTS records_inbox_event'))
      throw new Error('simulated disk failure');
    return original.call(this, sql);
  });
  await assert.rejects(storage.ensureEventQueueIndexes(), /simulated disk failure/);
  assert.equal(storage.eventQueueIndexesReady, false);
  assert.deepEqual(
    await storage.runSqlite((db) =>
      names.map((name) =>
        Boolean(db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name)),
      ),
    ),
    [true, false, false],
  );
  assert.deepEqual(
    (await storage.transaction(context, (tx) => tx.get('event_inbox', 'inbox-1'))).value,
    event,
  );
  injected.mock.restore();
  await storage.ensureEventQueueIndexes();
  assert.equal(storage.eventQueueIndexesReady, true);
});

test(
  'desktop upgrade shares in-flight recovery and pauses background work only for deferred scopes',
  { timeout: 15000 },
  async (t) => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'hh-event-index-runtime-'));
    const options = { dataRoot, deferEventQueueIndexes: true };
    const resumeStarted = Promise.withResolvers();
    const releaseResume = Promise.withResolvers();
    const graphModel = createServer((request, response) => {
      request.resume();
      response.setHeader('Content-Type', 'application/json');
      response.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ entities: [], facts: [] }) } }],
        }),
      );
    });
    let runtime;
    t.after(async () => {
      releaseResume.resolve();
      try {
        await runtime?.stop();
      } finally {
        await new Promise((resolve) => graphModel.close(resolve));
        await rm(dataRoot, { recursive: true, force: true });
      }
    });
    await new Promise((resolve) => graphModel.listen(0, '127.0.0.1', resolve));
    const storage = await openSqliteStorage(options);
    await storage.close();
    const runtimeConfigPath = join(dataRoot, 'runtime-profiles.json');
    await writeFile(runtimeConfigPath, JSON.stringify({ profiles: [] }));
    const alice = { tenantId: 'local', accountId: 'alice', token: 'event-index-upgrade-alice' };
    const bob = { tenantId: 'local', accountId: 'bob', token: 'event-index-upgrade-bob' };
    const attempted = [];
    const resumed = [];
    let failAlice = true;
    runtime = await startRuntimeService(
      readConfig(
        {},
        {
          version: 1,
          logLevel: 'silent',
          gateway: { port: 0 },
          storage: { dataRoot },
          accounts: [alice, bob],
          agent: { config: { workspaceRoot: join(dataRoot, 'agents') } },
          memory: {
            enabled: true,
            graph: {
              enabled: true,
              llm: {
                provider: 'openai-compatible',
                endpoint: 'http://127.0.0.1:' + graphModel.address().port + '/completions',
                model: 'fixture',
              },
            },
          },
          runtimeConfigPath,
        },
      ),
      {
        deferEventQueueIndexes: true,
        desktopDefaultCodex: true,
        createConversationIntegration: () => ({
          snapshotData: async () => ({}),
          tools: { list: () => [], invoke: () => assert.fail('No tools should be invoked') },
          sidechatToolNames: [],
          excludedTools: () => [],
          async resume(owner) {
            const { accountId } = owner.scope;
            attempted.push(accountId);
            if (accountId === alice.accountId && failAlice) {
              resumeStarted.resolve();
              await releaseResume.promise;
              throw new Error('simulated resume failure');
            }
            resumed.push(accountId);
          },
          isIdle: () => true,
          close: async () => {},
        }),
      },
    );
    const url = runtime.url + '/v1/conversations/storage-version';
    const authorization = 'Bearer ' + alice.token;
    async function version() {
      const response = await fetch(url, { headers: { authorization } });
      assert.equal(response.status, 200);
      return response.json();
    }
    async function upgrade() {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization,
          'content-type': 'application/json',
          accept: 'application/x-ndjson',
        },
        body: JSON.stringify({ version: 'auto' }),
      });
      assert.equal(response.status, 200);
      return response;
    }
    async function frames(response) {
      return (await response.text()).trim().split('\n').map(JSON.parse);
    }
    async function graphJob(account, operationId, expectedRevision = null) {
      const gateway = createGatewayClient({ baseUrl: runtime.url, token: account.token });
      await gateway.request('POST', '/v1/background-budget', { limit: null });
      const memory = createMemoryClient({
        request: (path, method = 'GET', body) => gateway.request(method, path, body),
      });
      const saved = await memory.upsert({
        memoryId: 'sample',
        operationId,
        expectedRevision,
        content: 'An isolated memory to index: ' + operationId,
        format: 'text',
        source: { kind: 'document', id: 'isolated-note' },
      });
      return {
        revision: saved.revision,
        read: async () => (await memory.get(saved.memoryId)).index.graph,
        wake: () => memory.setGraphEnabled({ enabled: true }),
      };
    }
    assert.deepEqual(await version(), {
      version: 'new',
      eventQueueIndexesReady: false,
      storageResumePending: true,
    });
    assert.deepEqual(attempted, []);

    const first = await upgrade();
    await resumeStarted.promise;
    const overlapping = await upgrade();
    const pending = { version: 'new', eventQueueIndexesReady: true, storageResumePending: true };
    assert.deepEqual(await version(), pending);
    const aliceJob = await graphJob(alice, 'during-recovery');
    const expectStoragePause = (job) =>
      t.waitFor(async () => {
        const graph = await job.read();
        assert.equal(graph.state, 'pending');
        assert.equal(graph.reason, 'storage_upgrade_pending');
      });
    await expectStoragePause(aliceJob);
    releaseResume.resolve();

    const [firstFrames, overlappingFrames] = await Promise.all([
      frames(first),
      frames(overlapping),
    ]);
    assert.ok(
      firstFrames.some(
        (frame) => frame.kind === 'events' && frame.completed === 3 && frame.total === 3,
      ),
    );
    assert.deepEqual(firstFrames.at(-1), { phase: 'failed' });
    assert.deepEqual(overlappingFrames.at(-1), { phase: 'failed' });
    assert.deepEqual(await version(), pending);
    assert.deepEqual(attempted, ['alice', 'bob']);
    assert.deepEqual(resumed, ['bob']);
    const bobJob = await graphJob(bob, 'recovery-succeeded');
    await t.waitFor(async () => assert.equal((await bobJob.read()).state, 'ready'));
    const failedScopeJob = await graphJob(alice, 'recovery-failed', aliceJob.revision);
    await expectStoragePause(failedScopeJob);

    const attemptsBeforeRetry = attempted.length;
    const resumesBeforeRetry = resumed.length;
    failAlice = false;
    assert.deepEqual((await frames(await upgrade())).at(-1), {
      phase: 'committed',
      version: 'new',
    });
    assert.deepEqual(attempted.slice(attemptsBeforeRetry), ['alice']);
    assert.deepEqual(resumed.slice(resumesBeforeRetry), ['alice']);
    assert.deepEqual(await version(), { ...pending, storageResumePending: false });
    await failedScopeJob.wake();
    await t.waitFor(async () => assert.equal((await failedScopeJob.read()).state, 'ready'));

    await runtime.stop();
    const reopened = await openSqliteStorage(options);
    try {
      assert.equal(reopened.eventQueueIndexesReady, true);
    } finally {
      await reopened.close();
    }
  },
);
