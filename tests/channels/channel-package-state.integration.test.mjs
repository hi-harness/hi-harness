import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createChannelHost } from '../../packages/channel-host/dist/index.js';
import { createPluginHost } from '../../packages/plugin-sdk/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { manifest } from '../fixtures/channel-applications.mjs';

const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'pa' },
  principalId: 'user',
  requestId: 'test',
  traceId: 'test',
};

test('purging an unmounted npm channel clears all its groups and preserves other owners and events', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-channel-purge-'));
  const storage = await openSqliteStorage({ dataRoot });
  const keys = new Set();
  const plugins = createPluginHost({ storage });
  const hooked = plugins.wrapStorage(storage);
  const collections = ['channel_checkpoints', 'channel_sync'];
  const deletions = [];
  let blockHidden = true;
  plugins.register({
    definition: {
      manifest: {
        id: 'channel-filter',
        kind: 'extension',
        version: '1.0.0',
        contractVersion: 1,
        implementation: 'experimental',
        capabilities: ['storage:intercept'],
      },
      async create(api) {
        api.storage.intercept({
          collections,
          async afterRead({ record }) {
            return record?.value.hidden ? null : (record?.value ?? null);
          },
          async beforeDelete({ collection, id, record }) {
            if (!record?.value.hidden) return;
            if (blockHidden) throw new Error('Deletion denied');
            deletions.push([collection, id]);
          },
        });
        return { async stop() {} };
      },
    },
    grants: ['storage:intercept'],
    storageCollections: collections,
  });
  const host = createChannelHost({
    storage: hooked,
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
    await plugins.close();
    await storage.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  await plugins.enable(context, 'channel-filter');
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
          await tx.put(collection, {
            id,
            expectedRevision: null,
            value: { checkpoint: id, hidden: id === groups[0] },
          });
      },
      { stream },
    );
    const visible = await hooked.transaction(context, (tx) => tx.list(collection, { limit: 200 }));
    assert.ok(!visible.items.some((item) => item.id === groups[0]));
    assert.ok(visible.items.some((item) => item.id === groups[1]));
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
  await assert.rejects(
    hooked.transaction(context, async (tx) => {
      for await (const _id of tx.channelGroupIds('channel_sync', 'other', target.id))
        assert.fail('Cannot enumerate another principal');
    }),
    { code: 'forbidden' },
  );
  await assert.rejects(host.purgePackage(context, 'new-install'), { code: 'unavailable' });
  assert.ok(
    await storage.transaction(context, (tx) => tx.get('channel_checkpoints', base(target.id))),
  );
  blockHidden = false;
  await host.purgePackage(context, 'new-install');
  assert.deepEqual(
    deletions,
    collections.map((collection) => [collection, groups[0]]),
  );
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

test('unmount drains trial writes, expires old callbacks and restores only the same trial on enable', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-channel-trial-'));
  const storage = await openSqliteStorage({ dataRoot });
  let transactions = 0;
  const channels = createChannelHost({
    storage: {
      transaction(...args) {
        transactions++;
        return storage.transaction(...args);
      },
    },
    channels: [],
    async loadIngressKey() {
      assert.fail('Trial credentials must stay in memory');
    },
  });
  let trial;
  const plugins = createPluginHost({
    storage,
    mountChannel(...args) {
      trial = args[3];
      return channels.mountPackage(...args);
    },
  });
  const gate = Promise.withResolvers();
  t.after(async () => {
    gate.resolve();
    await plugins.close();
    await channels.close();
    await storage.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const stopped = Promise.withResolvers();
  let current;
  plugins.register({
    definition: { manifest },
    developmentTrial: { sourceFingerprint: 'test-channel' },
    grants: [],
    async loadChannel() {
      return {
        presentation: { name: 'News', description: 'Trial' },
        async create(api) {
          current = api;
          return {
            capabilities: () => ({ ingress: ['webhook'], outbound: false, resumable: true }),
            async receive() {
              return [];
            },
            async start() {},
            async stop() {
              stopped.resolve();
            },
          };
        },
      };
    },
  });
  await plugins.enable(context, manifest.id);
  const { connectionId: id } = await channels.add(context, manifest.id, manifest.id);
  await channels.connect(context, id);
  const old = current;
  const secret = channels.ingressKey(context, id);
  await old.saveCheckpoint(id, 'private', 'mail');
  const status = {
    runId: 'one',
    groupId: 'mail',
    startedAt: new Date().toISOString(),
    state: 'running',
  };
  const pending = trial.transaction(() => gate.promise);
  old.reportSyncStatus(status);
  let disabled = false;
  const disabling = plugins.disable(context, manifest.id).then(() => {
    disabled = true;
  });
  await stopped.promise;
  await setImmediate();
  assert.equal(disabled, false, 'stop must wait for the queued status write');
  gate.resolve();
  await Promise.all([pending, disabling]);
  const before = transactions;
  await assert.rejects(old.loadCheckpoint(id, 'mail'), { name: 'AbortError' });
  await assert.rejects(old.saveCheckpoint(id, 'late', 'mail'), { name: 'AbortError' });
  old.reportSyncStatus({ ...status, runId: 'late' });
  assert.equal(transactions, before);
  assert.throws(() => channels.resolveIngress(id, secret));
  await plugins.enable(context, manifest.id);
  assert.notEqual(current, old);
  assert.equal(await current.loadCheckpoint(id, 'mail'), 'private');
  assert.equal(channels.ingressKey(context, id), secret);
  const [snapshot] = await channels.diagnostics(context);
  assert.deepEqual(
    snapshot.groups.map((group) => [group.runId, group.error]),
    [['one', 'interrupted']],
  );
  await storage.transaction(context, async (tx) => {
    for (const collection of ['channel_sync_background', 'channel_checkpoints', 'connections'])
      assert.deepEqual((await tx.list(collection, { limit: 10 })).items, []);
  });
});
