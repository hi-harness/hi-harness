import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { createComputerUseAccess } from '../../packages/policy/dist/index.js';
const owner = {
  scope: { tenantId: 'test', accountId: 'account', agentId: 'agent' },
  principalId: 'owner',
  requestId: 'test',
  traceId: 'test',
};
const target = {
  profileId: 'codex',
  server: 'cua_repl',
  appId: 'synthetic.app',
  appName: 'Synthetic app',
};

test('application grants survive a real database restart, isolate identities and profiles, and can be revoked', async (t) => {
  const root = await mkdtemp(tmpdir() + '/hh-app-grants-');
  let storage = await openSqliteStorage({ dataRoot: root });
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  let access = createComputerUseAccess(storage);
  assert.equal(await access.allowed(owner, 'codex', 'cua_repl', 'synthetic.app'), false);
  await access.remember(owner, target);
  await access.remember(owner, target);
  assert.equal((await access.list(owner)).length, 1);
  await storage.close();
  storage = await openSqliteStorage({ dataRoot: root });
  access = createComputerUseAccess(storage);
  assert.equal(await access.allowed(owner, 'codex', 'cua_repl', 'synthetic.app'), true);
  const [grant] = await access.list(owner);
  assert.equal('principalId' in grant, false);
  for (const stranger of [
    { ...owner, principalId: 'other' },
    { ...owner, scope: { ...owner.scope, accountId: 'other' } },
    { ...owner, scope: { ...owner.scope, agentId: 'other' } },
    { ...owner, scope: { ...owner.scope, tenantId: 'other' } },
  ]) {
    assert.deepEqual(await access.list(stranger), []);
    assert.equal(await access.allowed(stranger, 'codex', 'cua_repl', 'synthetic.app'), false);
    await assert.rejects(access.revoke(stranger, grant.id), { code: 'not_found' });
  }
  assert.equal(await access.allowed(owner, 'other-profile', 'cua_repl', 'synthetic.app'), false);
  assert.equal(await access.allowed(owner, 'codex', 'other-server', 'synthetic.app'), false);
  assert.equal(await access.allowed(owner, 'codex', 'cua_repl', 'other.app'), false);
  await access.revoke(owner, grant.id);
  assert.equal(await access.allowed(owner, 'codex', 'cua_repl', 'synthetic.app'), false);
});
