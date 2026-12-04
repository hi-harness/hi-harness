import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createChannelHost } from '../../packages/channel-host/dist/index.js';
import { createEventService } from '../../packages/events/dist/index.js';
import { openImBatches } from '../../plugins/channels/feishu/dist/im-batch.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';

const context = {
  principalId: 'sample-principal',
  scope: { tenantId: 'tenant', accountId: 'account', agentId: 'agent' },
  requestId: 'request',
  traceId: 'trace',
};
const connectionId = 'sample-connection';
const groupId = 'messages';
const event = (requestId) => ({
  request_id: requestId,
  timestamp: '2026-01-01T00:00:00.000Z',
  client: { os: 'cloud', app: 'sample', detail: {} },
  body: requestId,
});

test('a channel atomically publishes events and its cursor and replays a lost receipt after restart', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-checkpoint-publication-'));
  let close;
  let failAdmission = false;
  t.after(async () => {
    await close?.();
    await rm(dataRoot, { recursive: true, force: true });
  });
  async function start() {
    const storage = await openSqliteStorage({ dataRoot });
    const events = createEventService({
      storage,
      async onPersist(tx, record) {
        await tx.put('test-admission', { id: record.eventId, expectedRevision: null, value: true });
        if (failAdmission) throw new Error('admission failed');
      },
    });
    let publisher;
    const host = createChannelHost({
      storage,
      ingest: events.ingest,
      ingestBatch: events.ingestBatch,
      ingestBatchWithCheckpoint: events.ingestBatch,
      searchEvents: events.search,
      channels: [
        {
          connectionId,
          plugin: {
            manifest: {
              id: 'sample-channel',
              kind: 'channel',
              implementation: 'implemented',
              contractVersion: 1,
              version: '1',
            },
            async create(port) {
              publisher = port;
              return { async start() {}, async stop() {} };
            },
          },
        },
      ],
    });
    close = async () => {
      await host.close();
      await storage.close();
    };
    await host.connect(context, connectionId);
    return { events, publisher };
  }

  let { events, publisher } = await start();
  assert.equal(await publisher.loadCheckpointVersion(connectionId, groupId), null);
  await publisher.saveCheckpoint(connectionId, { offset: 0 }, groupId);
  await publisher.saveCheckpoint(connectionId, { legacy: true });
  const first = {
    groupId,
    batchId: 'batch-one',
    expectedRevision: 1,
    checkpoint: { offset: 1 },
  };
  failAdmission = true;
  await assert.rejects(publisher.publishBatch([event('one')], first), /admission failed/);
  assert.equal(await events.hasRequest(context, connectionId + ':one'), false);
  assert.deepEqual(await publisher.loadCheckpointVersion(connectionId, groupId), {
    checkpoint: { offset: 0 },
    revision: 1,
  });
  failAdmission = false;
  const receipt = await publisher.publishBatch([event('one')], first);
  assert.equal(receipt[0].status, 'persisted');
  assert.deepEqual(await publisher.loadCheckpoint(connectionId), { legacy: true });
  await close();
  ({ events, publisher } = await start());
  assert.deepEqual(await publisher.publishBatch([event('one')], first), receipt);
  await assert.rejects(publisher.publishBatch([event('changed')], first), { code: 'conflict' });
  await assert.rejects(publisher.publishBatch([event('two')], { ...first, batchId: 'batch-two' }), {
    code: 'conflict',
  });
  assert.equal(await events.hasRequest(context, connectionId + ':two'), false);
  assert.deepEqual(await publisher.loadCheckpointVersion(connectionId, groupId), {
    checkpoint: { offset: 1 },
    revision: 2,
  });
  assert.equal(await events.hasRequest(context, connectionId + ':one'), true);
});

test('Feishu publishes its frozen pending events with the checkpoint that clears them', async () => {
  const pending = [event('buffered')];
  let durable = { owner: 'sample-owner', connectedAt: 0, chats: {}, seen: {}, pending };
  const writes = [];
  let unavailable = true;
  const worker = {
    async request(operation) {
      assert.equal(operation, 'checkpoint');
      return structuredClone(durable);
    },
    async commit(input) {
      writes.push(input);
      if (unavailable) throw new Error('publication unavailable');
      durable = structuredClone(input.checkpoint);
    },
  };

  await assert.rejects(openImBatches(durable.owner, 'self', 0, worker), /publication unavailable/);
  assert.deepEqual(durable.pending, pending);
  unavailable = false;
  await openImBatches(durable.owner, 'self', 0, worker);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], writes[1]);
  assert.deepEqual(writes[1].events, pending);
  assert.deepEqual(writes[1].checkpoint.pending, []);
  await openImBatches(durable.owner, 'self', 0, worker);
  assert.equal(writes.length, 2);
});
