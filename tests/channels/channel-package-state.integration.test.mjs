import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createChannelHost } from '../../packages/channel-host/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { manifest } from '../fixtures/channel-applications.mjs';

test('purging an unmounted npm channel clears all its groups and preserves other owners and events', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-channel-purge-'));
  const storage = await openSqliteStorage({ dataRoot });
  const context = {
    scope: { tenantId: 't', accountId: 'a', agentId: 'pa' },
    principalId: 'user',
    requestId: 'test',
    traceId: 'test',
  };
  const keys = new Set();
  const host = createChannelHost({
    storage,
    channels: [],
    async loadIngressKey(_context, id) {
      keys.add(id);
      return id;
    },
    async deleteIngressKey(owner, id) {
      assert.equal(owner, context);
      keys.delete(id);
    },
  });
  t.after(async () => {
    await host.close();
    await storage.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  let report;
  const plugin = {
    manifest,
    presentation: { name: 'News', description: 'Test news' },
    async create(api) {
      report = api.reportSyncStatus;
      return {
        capabilities: () => ({ ingress: ['webhook'], outbound: false, resumable: true }),
        async receive() {
          return [];
        },
        async start({ connectionId }) {
          await api.saveCheckpoint(connectionId, 'ungrouped');
        },
        async stop() {},
      };
    },
  };
  const mount = async (dataId) => {
    const lifecycle = await host.mountPackage(context, plugin, false, undefined, dataId);
    const { connectionId } = await host.add(context, manifest.id, manifest.id);
    await host.connect(context, connectionId);
    return { id: connectionId, stop: lifecycle.stop };
  };
  const legacy = await mount();
  await legacy.stop();
  const restored = await mount(manifest.id);
  assert.equal(restored.id, legacy.id);
  await restored.stop();
  const target = await mount('new-install');
  assert.notEqual(target.id, legacy.id);
  await assert.rejects(host.purgePackage(context, 'new-install'));
  const base = (id) => JSON.stringify([context.principalId, id]);
  const group = (principal, id, name) => JSON.stringify([principal, id, name]);
  const preserved = [
    group('other', target.id, 'mail'),
    group(context.principalId, legacy.id, 'mail'),
    group(context.principalId, target.id + '-more', 'mail'),
  ];
  // Include groups no longer declared by the plugin and cross at least one page boundary.
  const groups = Array.from({ length: 104 }, (_, i) =>
    group(context.principalId, target.id, 'g' + i),
  );
  for (const [collection, stream] of [
    ['channel_checkpoints', 'events'],
    ['channel_sync', 'main'],
  ]) {
    await storage.transaction(
      context,
      async (tx) => {
        for (const id of [...preserved, ...groups])
          await tx.put(collection, { id, expectedRevision: null, value: { checkpoint: id } });
      },
      { stream },
    );
  }
  const timestamp = new Date().toISOString();
  const event = {
    request_id: 'news',
    timestamp,
    client: { os: 'test', app: 'news', detail: { connection_id: target.id } },
    body: 'keep this event',
  };
  await storage.transaction(
    context,
    (tx) =>
      tx.put('events', {
        id: 'news',
        expectedRevision: null,
        value: {
          eventId: 'news',
          received: { event, receive_timestamp: timestamp },
          evaluation: null,
        },
      }),
    { stream: 'events' },
  );
  const status = { runId: 'one', groupId: 'mail', startedAt: timestamp, state: 'running' };
  report(status);
  await target.stop();
  await host.purgePackage(context, 'new-install');
  report(status);
  assert.deepEqual([...keys], [legacy.id]);
  await storage.transaction(context, async (tx) => {
    assert.equal(await tx.get('channel_sync_background', base(target.id)), null);
    for (const collection of ['connections', 'channel_sync', 'channel_checkpoints']) {
      const { items } = await tx.list(collection, { limit: 200 });
      const expected = collection === 'connections' ? [] : preserved;
      assert.deepEqual(
        items.map((item) => item.id).sort(),
        [...expected, ...(collection === 'channel_sync' ? [] : [base(legacy.id)])].sort(),
      );
    }
    assert.deepEqual((await tx.get('events', 'news')).value.received.event, event);
  });
});
