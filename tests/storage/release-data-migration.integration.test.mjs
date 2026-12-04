import { testDirectory } from '../support/test-directory.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';

const scope = { tenantId: 'tenant', accountId: 'account', agentId: 'agent' };
async function directory(t) {
  const root = await testDirectory('hh-merged-storage-');

  return root;
}
async function legacy(t) {
  const dataRoot = await directory(t);
  await mkdir(join(dataRoot, 'db'));
  const filename = join(dataRoot, 'db', 'pa.sqlite');
  const db = new DatabaseSync(filename);
  db.exec(await readFile(new URL('../fixtures/storage/release-v3.sql', import.meta.url), 'utf8'));
  db.prepare('INSERT INTO records VALUES (?,?,?,?,?,?)').run(
    'tenant',
    'legacy-space',
    'events',
    'e1',
    2,
    '{"preserved":true}',
  );
  db.exec(`INSERT INTO goals VALUES ('goal', 'tenant', 'legacy-space', 'owner', 'Goal', 'Description', NULL, 'ongoing', 'home', '[]', '[]', 'active', 1, 1, 'now', 'now');
    INSERT INTO goal_sessions VALUES ('goal', 'session', 0, 0, NULL, '[]', 'idle');
    INSERT INTO tasks VALUES ('task', 'goal', 'Task', 'Description', '[]', '[]', 'open', 1, 'now', 'now');`);
  return { dataRoot, filename, db };
}

test('ambiguous legacy ownership fails with a complete migration rollback', async (t) => {
  const { dataRoot, filename, db } = await legacy(t);
  db.prepare('INSERT INTO records VALUES (?,?,?,?,?,?)').run(
    'tenant',
    'other-space',
    'events',
    'e2',
    1,
    '{}',
  );
  db.close();
  await assert.rejects(openSqliteStorage({ dataRoot }), /explicit legacyScope/);
  await assert.rejects(
    openSqliteStorage({ dataRoot, legacyScope: scope, legacyWorkspaceId: 'legacy-space' }),
    /multiple ownership scopes/,
  );
  const check = new DatabaseSync(filename);
  t.after(() => check.close());
  assert.equal(check.prepare('PRAGMA user_version').get().user_version, 3);
  assert.equal(check.prepare('SELECT count(*) AS n FROM records').get().n, 2);
  assert.ok(
    check
      .prepare('PRAGMA table_info(goals)')
      .all()
      .some((c) => c.name === 'workspace_id'),
  );
});
