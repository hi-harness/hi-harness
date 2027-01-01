import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRuntimeConversationService } from '../../packages/conversations/dist/index.js';
import {
  createRuntimeHost,
  createRuntimeModelSettings,
  getConfiguredModel,
} from '../../packages/runtime/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';

const ctx = {
  scope: { tenantId: 'test', accountId: 'owner', agentId: 'pa' },
  principalId: 'owner',
  requestId: 'test',
  traceId: 'test',
};
const draft = {
  name: 'Example',
  expectedRevision: null,
  endpoints: ['responses', 'chat-completions'].map((protocol) => ({
    protocol,
    baseUrl: 'https://example.org/v1',
  })),
  models: [{ name: 'Custom', model: 'custom' }],
};
async function fixture(t, resolve = async (profileId) => ({ id: profileId + '-native' })) {
  const root = await mkdtemp(join(tmpdir(), 'hh-backfill-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const profiles = ['codex', 'pi', 'openclaw', 'four', 'five', 'six'].map((profileId) => ({
    profileId,
    hostId: 'local',
    kind: ['pi', 'openclaw'].includes(profileId) ? profileId : 'codex',
    modelProtocols: profileId === 'pi' ? ['responses', 'chat-completions'] : ['responses'],
    deferSessionCreation: true,
  }));
  const host = createRuntimeHost({ storage }, profiles);
  const calls = [];
  const bundle = createRuntimeConversationService({
    storage,
    runtimes: host,
    runtimeProfileId: 'codex',
    async defaultModel(_ctx, id) {
      calls.push(id);
      return resolve(id);
    },
    async validateConfiguredModel(tx, context, model) {
      const found = await getConfiguredModel(tx, context, model.configurationId);
      assert.equal(found.model, model.id);
    },
  });
  const queue = bundle.conversations;
  const settings = createRuntimeModelSettings({
    storage,
    providers: [],
    detachConversationModels: queue.detachConversationModels,
    modelTarget(_context, profileId) {
      const profile = profiles.find((p) => p.profileId === profileId);
      return { profileId, kind: profile.kind, protocols: profile.modelProtocols };
    },
  });
  t.after(async () => {
    await bundle.close();
    await settings.close();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const { api } = settings;
  const saved = await api.saveConfiguredModelProvider(ctx, draft);
  const model = { configurationId: saved.models[0].id, id: 'custom' };
  const main = (await queue.main(ctx)).conversationId;
  const goal = async () =>
    (await queue.goal(ctx, { goalId: randomUUID(), title: 'goal' })).conversationId;
  const side = async (profileId) =>
    (
      await queue.create(ctx, {
        clientConversationId: randomUUID(),
        title: 'side',
        historyProfileId: profileId,
      })
    ).conversationId;
  const get = (id) => queue.get(ctx, id);
  const select = (id, profile = 'codex', choice = model, permission = 'ask') =>
    queue.selectProfile(ctx, id, profile, choice, permission);
  const remove = () => api.deleteConfiguredModelProvider(ctx, saved.id, saved.revision);
  const fill = (id, profileId = 'codex') =>
    bundle.chat.selectRuntime(ctx, id, { profileId, fillMissingModel: true });
  const transaction = (fn) => storage.transaction(ctx, fn);
  return {
    host,
    api,
    saved,
    model,
    queue,
    main,
    goal,
    side,
    select,
    get,
    calls,
    remove,
    fill,
    transaction,
  };
}

test('each profile resolves once, shared and independent choices emit detach and replacement changes', async (t) => {
  const { queue, main, goal, side, get, select, calls, remove, transaction } = await fixture(t);
  await select(main);
  const inherited = await goal();
  const distinct = await goal();
  await select(distinct, 'pi', undefined, 'full');
  const draftId = await side('pi');
  await select(draftId, 'pi');
  const cursor = await queue.syncCursor(ctx);
  await remove();
  assert.deepEqual(calls.sort(), ['codex', 'pi']);
  for (const id of [main, inherited, distinct, draftId]) {
    const row = await get(id);
    assert.equal(row.runtimeProfileId, [main, inherited].includes(id) ? 'codex' : 'pi');
    assert.deepEqual(row.runtimeModel, { id: row.runtimeProfileId + '-native' });
    assert.equal(row.runtimePermission, id === distinct ? 'full' : 'ask');
  }
  const changes = (await queue.changes(ctx, cursor)).changes;
  assert.equal(changes.length, 8);
  for (const id of [main, inherited, distinct, draftId]) {
    const events = changes.filter(
      (event) => event.type === 'conversation.created' && event.conversation.conversationId === id,
    );
    assert.equal(events.length, 2);
    assert.equal(events[0].conversation.runtimeModel, undefined);
    assert.deepEqual(events[1].conversation.runtimeModel, (await get(id)).runtimeModel);
  }
  assert.equal(
    await transaction((tx) => tx.get('conversation-runtime-selection', inherited)),
    null,
  );
  await select(main, 'pi', { id: 'manual' });
  assert.equal((await get(inherited)).runtimeModel.id, 'manual');
  assert.equal((await get(distinct)).runtimeModel.id, 'pi-native');
});

test('legacy shared view is migrated, legacy Goal resumes inheritance and shadow fields are silent', async (t) => {
  const { queue, model, main, goal, remove, get, select, transaction } = await fixture(t);
  const legacy = await goal();
  const independent = await goal();
  await select(independent, 'codex', { id: 'keep' });
  await transaction(async (tx) => {
    for (const id of [main, independent]) {
      const row = await tx.get('conversation-views', id);
      await tx.put('conversation-views', {
        id,
        expectedRevision: row.revision,
        value: {
          ...row.value,
          runtimeProfileId: 'codex',
          runtimePermission: 'ask',
          runtimeModel: model,
        },
      });
    }
    await tx.put('goal-runtime-model', {
      id: legacy,
      expectedRevision: null,
      value: { profileId: 'codex', model },
    });
  });
  const cursor = await queue.syncCursor(ctx);
  await remove();
  assert.equal((await get(main)).runtimeModel.id, 'codex-native');
  assert.equal((await get(legacy)).runtimeModel.id, 'codex-native');
  assert.equal((await get(independent)).runtimeModel.id, 'keep');
  const changes = (await queue.changes(ctx, cursor)).changes;
  assert.equal(changes.length, 4);
  assert.ok(changes.every((change) => change.conversation.conversationId !== independent));
  await transaction(async (tx) => {
    assert.equal(await tx.get('goal-runtime-model', legacy), null);
    for (const id of [main, independent])
      assert.equal((await tx.get('conversation-views', id)).value.runtimeModel, undefined);
  });
});

test('endpoint removal detaches only newly incompatible profiles and cosmetic edits do nothing', async (t) => {
  const { api, saved, calls, queue, model, main, goal, get, select } = await fixture(t);
  await select(main);
  const independent = await goal();
  await select(independent, 'pi');
  const cursor = await queue.syncCursor(ctx);
  const update = {
    ...draft,
    id: saved.id,
    expectedRevision: saved.revision,
    name: 'Updated',
    models: [{ ...draft.models[0], id: model.configurationId }],
  };
  const renamed = await api.saveConfiguredModelProvider(ctx, update);
  assert.equal(await queue.syncCursor(ctx), cursor);
  await api.saveConfiguredModelProvider(ctx, {
    ...update,
    expectedRevision: renamed.revision,
    endpoints: draft.endpoints.slice(1),
  });
  assert.deepEqual(calls, ['codex']);
  assert.equal((await get(main)).runtimeModel.id, 'codex-native');
  assert.deepEqual((await get(independent)).runtimeModel, model);
  assert.equal((await queue.changes(ctx, cursor)).changes.length, 2);
});

test('an empty Pi catalog stays empty, then a conditional Goal fill writes the shared selection only', async (t) => {
  let available;
  const { main, goal, get, select, remove, fill, calls, queue, transaction } = await fixture(
    t,
    async () => available,
  );
  await select(main, 'pi');
  const inherited = await goal();
  await remove();
  assert.equal((await get(inherited)).runtimeModel, undefined);
  available = { id: 'recovered' };
  assert.equal((await fill(inherited)).model, undefined);
  const cursor = await queue.syncCursor(ctx);
  assert.equal((await fill(inherited, 'pi')).model.id, 'recovered');
  assert.equal((await get(main)).runtimeModel.id, 'recovered');
  assert.equal((await get(inherited)).runtimePermission, 'ask');
  assert.equal((await queue.changes(ctx, cursor)).changes.length, 2);
  assert.equal(
    await transaction((tx) => tx.get('conversation-runtime-selection', inherited)),
    null,
  );
  await fill(main, 'pi');
  assert.deepEqual(calls, ['pi', 'pi']);
});

test('bound OpenClaw is cleared and never backfilled while an unbound draft can recover', async (t) => {
  const { side, select, remove, get, fill, calls, transaction } = await fixture(t);
  const id = await side('openclaw');
  await select(id, 'openclaw');
  await transaction((tx) =>
    tx.put('conversation-runtime-sessions', {
      id,
      expectedRevision: null,
      value: [{ profileId: 'openclaw', kind: 'openclaw', nativeSessionId: 'session' }],
    }),
  );
  await remove();
  assert.equal((await get(id)).runtimeModel, undefined);
  const blocked = await fill(id, 'openclaw');
  assert.equal(blocked.model, undefined);
  assert.equal(blocked.canSend, false);
  assert.deepEqual(calls, []);
  const unbound = await side('openclaw');
  assert.equal((await fill(unbound, 'openclaw')).model.id, 'openclaw-native');
});

for (const race of ['manual', 'delete candidate', 'native-only', 'permission']) {
  test('pending fallback respects concurrent ' + race, async (t) => {
    const ready = Promise.withResolvers();
    const result = Promise.withResolvers();
    const { api, host, main, select, remove, get, goal } = await fixture(t, async () => {
      ready.resolve();
      return result.promise;
    });
    await select(main);
    const independent = await goal();
    await select(independent, 'codex', undefined, 'full');
    const other = await api.saveConfiguredModelProvider(ctx, draft);
    const candidate = { id: 'custom', configurationId: other.models[0].id };
    const pending = remove();
    await ready.promise;
    assert.equal((await get(main)).runtimeModel, undefined);
    if (race === 'manual') await select(main, 'codex', { id: 'chosen' });
    if (race === 'permission') await select(main, 'codex', null, 'full');
    if (race === 'delete candidate')
      await api.deleteConfiguredModelProvider(ctx, other.id, other.revision);
    if (race === 'native-only')
      await host.saveModelPolicy(ctx, {
        profileId: 'codex',
        expectedRevision: 0,
        mode: 'native-only',
      });
    result.resolve(candidate);
    await pending;
    assert.equal((await get(main)).runtimeModel?.id, race === 'manual' ? 'chosen' : undefined);
    assert.deepEqual(
      (await get(independent)).runtimeModel,
      ['manual', 'permission'].includes(race) ? candidate : undefined,
    );
  });
}

test('deadline caps discovery at four concurrent profiles and late results cannot commit', async (t) => {
  const result = Promise.withResolvers();
  const { goal, select, remove, calls, get } = await fixture(t, async () => result.promise);
  const targets = [];
  for (const profile of ['codex', 'pi', 'four', 'five', 'six']) {
    const id = await goal();
    await select(id, profile);
    targets.push(id);
  }
  await remove();
  assert.equal(calls.length, 4);
  result.resolve({ id: 'late' });
  await new Promise((done) => setImmediate(done));
  for (const id of targets) assert.equal((await get(id)).runtimeModel, undefined);
});

test('more than a page of inheriting Goals receive both events without creating overrides', async (t) => {
  const { queue, main, get, select, calls, remove, transaction } = await fixture(t);
  await select(main);
  const ids = Array.from({ length: 105 }, () => randomUUID());
  await transaction(async (tx) => {
    const { value } = await tx.get('conversation-views', main);
    for (const id of ids)
      await tx.put('conversation-views', {
        id,
        expectedRevision: null,
        value: { ...value, conversationId: id, purpose: 'goal', goalId: randomUUID() },
      });
  });
  let cursor = await queue.syncCursor(ctx);
  await remove();
  const changes = [];
  for (;;) {
    const page = await queue.changes(ctx, cursor);
    changes.push(...page.changes);
    if (!page.hasMore) break;
    cursor = page.cursor;
  }
  assert.equal(changes.length, 212);
  assert.equal(new Set(changes.map((c) => c.conversation.conversationId)).size, 106);
  assert.equal((await get(ids.at(-1))).runtimeModel.id, 'codex-native');
  assert.deepEqual(calls, ['codex']);
  assert.deepEqual(
    await transaction((tx) => tx.getMany('conversation-runtime-selection', ids)),
    [],
  );
});

test('legacy view-only Goal without a saved Main choice restores shared ownership', async (t) => {
  const { goal, model, main, get, remove, transaction } = await fixture(t);
  const id = await goal();
  await transaction(async (tx) => {
    const row = await tx.get('conversation-views', id);
    await tx.put('conversation-views', {
      id,
      expectedRevision: row.revision,
      value: {
        ...row.value,
        runtimeProfileId: 'pi',
        runtimeModel: model,
        runtimePermission: 'ask',
      },
    });
  });
  await remove();
  assert.equal((await get(id)).runtimeModel.id, 'pi-native');
  assert.equal((await get(main)).runtimeModel.id, 'pi-native');
  assert.equal(await transaction((tx) => tx.get('conversation-runtime-selection', id)), null);
});

test('a conditional fill cannot pin a Goal after its shared model changes concurrently', async (t) => {
  const ready = Promise.withResolvers();
  const result = Promise.withResolvers();
  const { main, goal, select, fill, transaction } = await fixture(t, async () => {
    ready.resolve();
    return result.promise;
  });
  await select(main, 'pi', null);
  const inherited = await goal();
  const pending = fill(inherited, 'pi');
  await ready.promise;
  await select(main, 'pi', { id: 'manual' }, 'full');
  result.resolve({ id: 'late' });
  const snapshot = await pending;
  assert.equal(snapshot.model.id, 'manual');
  assert.equal(snapshot.permission, 'full');
  assert.equal(
    await transaction((tx) => tx.get('conversation-runtime-selection', inherited)),
    null,
  );
});

for (const edit of ['auth header', 'allowed protocols']) {
  test(edit + ' incompatibility can detach one profile while preserving another', async (t) => {
    const { api, saved, calls, model, main, goal, get, select } = await fixture(t);
    const compatible = await goal();
    await select(main);
    await select(compatible, 'pi');
    await api.saveConfiguredModelProvider(ctx, {
      ...draft,
      id: saved.id,
      expectedRevision: saved.revision,
      endpoints:
        edit === 'auth header'
          ? [{ ...draft.endpoints[0], authHeader: 'x-api-key' }, draft.endpoints[1]]
          : draft.endpoints,
      models: [
        {
          ...draft.models[0],
          id: model.configurationId,
          ...(edit === 'allowed protocols' && { allowedProtocols: ['chat-completions'] }),
        },
      ],
    });
    assert.deepEqual(calls, ['codex']);
    assert.equal((await get(main)).runtimeModel.id, 'codex-native');
    assert.deepEqual((await get(compatible)).runtimeModel, model);
  });
}
