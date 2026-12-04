import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ChannelError } from '../../packages/contracts/dist/index.js';
import { createChannelHost } from '../../packages/channel-host/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';

const plugin = (id, onSync) => ({
  presentation: {
    name: id,
    description: 'Test source',
    summary: 'Test collection',
    logo: 'data:image/svg+xml,<svg/>',
    sources: [{ id: 'inbox', name: 'Test events', icon: 'message', eventApp: 'test' }],
    abilities: [],
    permissions: [],
  },
  manifest: {
    id,
    kind: 'channel',
    version: '0.0.0',
    contractVersion: 1,
    implementation: 'experimental',
  },
  async create(host) {
    return {
      capabilities: () => ({ ingress: ['device'], outbound: false, resumable: true }),
      async start() {},
      async stop() {},
      async deliver() {
        throw new ChannelError('unsupported');
      },
      async receive(input) {
        return [await host.publish(input)];
      },
      ...(onSync
        ? {
            async sync() {
              onSync();
              await new Promise((resolve) => {
                if (host.signal.aborted) resolve();
                else host.signal.addEventListener('abort', resolve, { once: true });
              });
            },
          }
        : {}),
    };
  },
});

test(
  'cancelled checkpoint writes roll back before a replacement saves its checkpoint',
  { timeout: 5000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'hh-checkpoint-fence-'));
    const storage = await openSqliteStorage({ dataRoot: directory });
    const context = {
      scope: { tenantId: 'local', accountId: 'fence', agentId: 'default' },
      principalId: 'fence',
      requestId: 'fence',
      traceId: 'fence',
    };
    const oldPut = Promise.withResolvers();
    let delayOldWrite = false;
    let channel;
    const host = createChannelHost({
      storage: {
        transaction: (request, operation) =>
          storage.transaction(request, (tx) =>
            operation({
              ...tx,
              async put(collection, input) {
                const result = await tx.put(collection, input);
                if (collection === 'channel_checkpoints' && delayOldWrite) {
                  delayOldWrite = false;
                  oldPut.resolve();
                  await new Promise((resolve) => setTimeout(resolve, 30));
                }
                return result;
              },
            }),
          ),
      },
      ingest: async () => assert.fail('unexpected event'),
      searchEvents: async () => ({ items: [] }),
      channels: [
        {
          connectionId: 'fence',
          plugin: {
            ...plugin('fence'),
            async create(value) {
              channel = value;
              return plugin('fence').create(value);
            },
          },
        },
      ],
    });
    t.after(async () => {
      await host.close();
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    });
    await host.connect(context, 'fence');
    await channel.saveCheckpoint('fence', { round: 0 }, 'mail');
    const abort = new AbortController();
    delayOldWrite = true;
    const rejected = assert.rejects(
      channel.saveCheckpoint('fence', { round: 1 }, 'mail', abort.signal),
    );
    await oldPut.promise;
    abort.abort();
    await rejected;
    assert.deepEqual(await channel.loadCheckpoint('fence', 'mail'), { round: 0 });
    await channel.saveCheckpoint('fence', { round: 2 }, 'mail', new AbortController().signal);
    assert.deepEqual(await channel.loadCheckpoint('fence', 'mail'), { round: 2 });
  },
);
