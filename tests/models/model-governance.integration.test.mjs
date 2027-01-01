import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import {
  createRuntimeHost,
  withStaticModels,
  createRuntimeModelSettings,
} from '../../packages/runtime/dist/index.js';

const context = {
  principalId: 'owner',
  scope: { tenantId: 'test', accountId: 'owner', agentId: 'pa' },
  requestId: 'r',
  traceId: 't',
};
const model = {
  provider: 'hh-team',
  protocol: 'responses',
  id: 'private',
  apiKey: 'synthetic',
  baseUrl: 'https://example.org/v1',
};
async function fixture(t, registry) {
  const root = await mkdtemp(join(tmpdir(), 'hh-policies-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const created = [];
  const closed = [];
  const profile = {
    profileId: 'main',
    kind: 'codex',
    hostId: 'local',
    modelProtocols: ['responses'],
    async create({ model }) {
      created.push(model);
      return {
        harness: {
          canListModels: true,
          listModels: async () => [
            { source: 'native', id: 'native', name: 'Native', isDefault: true },
          ],
        },
        close: async () => closed.push(model),
      };
    },
  };
  const host = createRuntimeHost(
    {
      storage,
      tools: { list: async () => [] },
      systemPrompt: 'test',
      modelRegistry: registry ?? withStaticModels(undefined, [model]),
      bindRuntime: async () => ({
        adapter: { send: async () => assert.fail('dispatch bypassed policy') },
        idle: () => true,
        close: async () => {},
      }),
    },
    [profile, { ...profile, profileId: 'locked', nativeModelsOnly: true }],
  );
  t.after(async () => {
    await host.close();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  return { host, profile, created, closed, storage };
}
test('on-demand static settings, policy CAS, per-principal isolation and stale dispatch', async (t) => {
  const { host, profile, created, closed } = await fixture(t);
  assert.deepEqual(await host.modelPolicy(context, 'main'), {
    profileId: 'main',
    revision: 0,
    mode: 'coexist',
    lockedByHost: false,
  });
  const models = await host.models(context, 'main');
  assert.deepEqual(created, [undefined]);
  assert.equal(models.length, 2);
  const [native, external] = models;
  assert.equal(native.isDefault, true);
  assert.equal(external.isDefault, undefined);
  assert.equal(external.apiKey, undefined);
  const selection = { model: external, conversationId: 'chat' };
  const adapter = await host.acquire(context, profile, selection);
  assert.equal(created.at(-1).apiKey, 'synthetic');
  const policy = { profileId: 'main', expectedRevision: 0, mode: 'native-only' };
  const saved = await host.saveModelPolicy(context, policy);
  assert.equal(saved.revision, 1);
  assert.deepEqual(await host.modelPolicy(context, 'main'), saved);
  assert.equal(adapter.isCurrent(), false);
  assert.equal(closed.length, 1);
  assert.equal(
    (await host.modelPolicy({ ...context, principalId: 'other' }, 'main')).mode,
    'coexist',
  );
  assert.deepEqual(host.list(context)[0].modelProtocols, ['responses']);
  assert.deepEqual(await host.models(context, 'main'), [native]);
  await assert.rejects(host.saveModelPolicy(context, policy), { code: 'conflict' });
  await assert.rejects(host.acquire(context, profile, selection), { code: 'forbidden' });
  await assert.rejects(adapter.send({ context: { runtime: { model: external } } }), {
    code: 'forbidden',
  });
  await assert.rejects(
    host.completeSidechatTitle(context, 'main', {
      model: external,
      signal: AbortSignal.timeout(500),
    }),
    { code: 'forbidden' },
  );
  await assert.rejects(host.runEventDispatch(context, { profileId: 'main', model: external }), {
    code: 'forbidden',
  });
  await assert.rejects(host.forkSidechat(context, { profileId: 'main', model: external }), {
    code: 'forbidden',
  });
  await assert.rejects(
    host.saveModelPolicy(context, { ...policy, profileId: 'locked', mode: 'coexist' }),
    { code: 'forbidden' },
  );
  assert.equal((await host.modelPolicy(context, 'locked')).lockedByHost, true);
  await host.saveModelPolicy(context, { ...policy, expectedRevision: 1, mode: 'coexist' });
  assert.equal((await host.models(context, 'main')).length, 2);
});
test('account projections include the union of supported protocols, deduplicate and remove defaults', async (t) => {
  const { storage } = await fixture(t);
  const settings = createRuntimeModelSettings({
    storage,
    providers: [
      {
        id: 'account',
        name: 'Shared',
        runtimes: { pi: ['responses', 'chat-completions'] },
        async models(_, protocol) {
          return ['common', protocol].map((id) => ({
            id,
            name: id,
            source: 'custom',
            isDefault: true,
          }));
        },
      },
    ],
  });
  t.after(() => settings.close());
  const available = await settings.registry.list(context, {
    profileId: 'pi',
    kind: 'pi',
    protocols: ['chat-completions', 'responses'],
  });
  assert.deepEqual(
    available.map((m) => m.id),
    ['common', 'responses', 'chat-completions'],
  );
  assert.ok(available.every((m) => !Object.hasOwn(m, 'isDefault')));
});
test('shared model discovery rejects local addresses and mixed saved credentials before I/O', async (t) => {
  const { storage } = await fixture(t);
  const settings = createRuntimeModelSettings({ storage, providers: [], shared: true });
  t.after(() => settings.close());
  for (const baseUrl of [
    'http://example.org',
    'https://127.0.0.1',
    'https://[::1]',
    'https://[::ffff:127.0.0.1]',
    'https://169.254.169.254',
  ]) {
    await assert.rejects(
      settings.api.discoverProviderCatalog(context, { protocol: 'gemini', baseUrl }),
      { code: 'forbidden' },
    );
  }
});

test('event dispatch releases its one-shot route even when the driver fails to start', async (t) => {
  const calls = [];
  const host = createRuntimeHost(
    {
      tools: { list: async () => [] },
      systemPrompt: 'test',
      modelRegistry: {
        async resolve(_context, _target, _selection, _id, lifetime) {
          calls.push(lifetime);
          return { model, release: () => calls.push('released') };
        },
      },
    },
    [
      {
        profileId: 'main',
        kind: 'codex',
        hostId: 'local',
        modelProtocols: ['responses'],
        async create() {
          throw new Error('startup failure');
        },
      },
    ],
  );
  t.after(() => host.close());
  await assert.rejects(
    host.runEventDispatch(context, {
      profileId: 'main',
      model: { id: 'private', provider: 'hh-team' },
      conversationId: 'synthetic',
      signal: new AbortController().signal,
    }),
    /startup failure/,
  );
  assert.deepEqual(calls, ['one-shot', 'released']);
});

test('an in-flight catalog cannot repopulate deleted models or bypass a new policy', async (t) => {
  let invalidate;
  let ready, finish;
  const registry = {
    onChanged(listener) {
      invalidate = listener;
      return () => {};
    },
    async list() {
      ready.resolve();
      return finish.promise;
    },
  };
  const { host } = await fixture(t, registry);
  const stale = [{ id: 'retired', configurationId: 'test', name: 'old', source: 'custom' }];
  for (const action of ['delete', 'policy']) {
    ready = Promise.withResolvers();
    finish = Promise.withResolvers();
    const loading = host.models(context, 'main');
    await ready.promise;
    if (action === 'delete') await invalidate(context, ['test']);
    else
      await host.saveModelPolicy(context, {
        profileId: 'main',
        mode: 'native-only',
        expectedRevision: 0,
      });
    finish.resolve(stale);
    await loading;
    assert.deepEqual(host.cachedModels(context, 'main'), []);
  }
});
