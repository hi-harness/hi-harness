import { createAccountSecretStore, createScopedSecretStore } from '../dist/index.js';
import assert from 'node:assert/strict';
import test from 'node:test';

const context = { scope: { tenantId: 't', accountId: 'a', agentId: 'bot' }, principalId: 'owner' };

function memoryStore() {
  const values = new Map();
  return {
    read: async (key) => values.get(key) ?? null,
    write: async (key, value) => values.set(key, value),
    delete: async (key) => values.delete(key),
  };
}

test('a channel grant belongs to its tenant, account, agent and principal', async () => {
  const store = memoryStore();
  const channel = (ctx) => createScopedSecretStore(store, ctx, 'mail', 'inbox');
  await channel(context).write('refresh', 'token');
  for (const key of Object.keys(context.scope)) {
    const other = { ...context, scope: { ...context.scope, [key]: 'other' } };
    assert.equal(await channel(other).read('refresh'), null, key);
  }
  assert.equal(await channel({ ...context, principalId: 'other' }).read('refresh'), null);
  assert.equal(await channel(context).read('refresh'), 'token');
});

test('revoking one connector leaves another connector’s grant usable', async () => {
  const store = memoryStore();
  const personal = createScopedSecretStore(store, context, 'mail', 'personal');
  const work = createScopedSecretStore(store, context, 'mail', 'work');
  await personal.write('refresh', 'personal-token');
  await work.write('refresh', 'work-token');
  await work.delete('refresh');
  assert.equal(await work.read('refresh'), null);
  assert.equal(await personal.read('refresh'), 'personal-token');
});

test('account login is shared across that account’s agents and isolated from channel credentials', async () => {
  const store = memoryStore();
  const login = createAccountSecretStore(store, context, 'sso');
  await login.write('session', 'login');
  const switched = { ...context, scope: { ...context.scope, agentId: 'second-pa' } };
  assert.equal(await createAccountSecretStore(store, switched, 'sso').read('session'), 'login');
  assert.equal(
    await createScopedSecretStore(store, context, 'sso', 'account-login').read('session'),
    null,
  );
  assert.equal(
    await createAccountSecretStore(
      store,
      { ...context, scope: { ...context.scope, accountId: 'other' } },
      'sso',
    ).read('session'),
    null,
  );
});
