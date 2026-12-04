import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, realpath, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { allocateIdentifiedPrivateFile } from '@hh/fs';
import { MissingStorageDataError } from '../../packages/storage/dist/backend.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import {
  openSqliteV2Layout,
  sqliteV2AgentDomains,
  sqliteV2Files,
} from '../../plugins/storage/sqlite/dist/v2/layout.js';
import { testDirectory } from '../support/test-directory.mjs';

const scope = { tenantId: 'fixture', accountId: 'one', agentId: 'default' };

test('refuses to allocate v2 files inside a directory containing unrelated data', async () => {
  const root = await testDirectory('sqlite-v2-unowned-');
  await writeFile(join(root, 'pa.sqlite'), 'unowned');
  await assert.rejects(openSqliteV2Layout(root, 'create'), /unowned files/);
  await assert.rejects(access(join(root, 'shared.sqlite')), { code: 'ENOENT' });
});

test('opens one shared file and five isolated files for each default PA', async (t) => {
  const root = join(await testDirectory('sqlite-v2-'), 'candidate');
  const layout = await openSqliteV2Layout(root, 'create');
  t.after(() => layout.close());
  const [first, same, second] = await Promise.all([
    layout.ensureAgent(scope),
    layout.ensureAgent(scope),
    layout.ensureAgent({ ...scope, accountId: 'two' }),
  ]);
  assert.equal(first, same);
  assert.notEqual(first.directory, second.directory);
  const files = [layout.shared, ...Object.values(first.files), ...Object.values(second.files)];
  assert.equal(new Set(files.map((file) => file.path)).size, 11);
  for (const file of files) {
    assert.equal(file.database.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(
      file.database.prepare('PRAGMA user_version').get().user_version,
      layout.schemaVersion,
    );
    assert.equal(
      file.database.prepare('SELECT name FROM sqlite_schema WHERE name=?').get(file.recordTable)
        .name,
      file.recordTable,
    );
  }
  first.files.conversations.database
    .prepare('INSERT INTO conversation_records VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('fixture', 'one', 'default', 'conversation-views', 'message', 4, '{"label":"one"}');
  assert.equal(
    second.files.conversations.database
      .prepare('SELECT count(*) AS n FROM conversation_records')
      .get().n,
    0,
  );
  await layout.close();

  const reopened = await openSqliteV2Layout(root, 'reopen');
  t.after(() => reopened.close());
  assert.equal(reopened.listAgents().length, 2);
  assert.equal(reopened.getAgent(scope).directory, first.directory);
  assert.deepEqual(
    reopened.getAgent(scope).files.conversations.identity,
    first.files.conversations.identity,
  );
  assert.equal(
    reopened
      .getAgent(scope)
      .files.conversations.database.prepare('SELECT revision FROM conversation_records WHERE id=?')
      .get('message').revision,
    4,
  );
});

test('resumes an interrupted owned PA reservation and never recreates a missing published file', async (t) => {
  const root = join(await realpath(await testDirectory('sqlite-v2-pending-')), 'candidate');
  const layout = await openSqliteV2Layout(root, 'create', 'candidate-operation');
  t.after(() => layout.close());
  layout.shared.database
    .prepare('INSERT INTO hh_storage_v2_agents(tenant, account, agent) VALUES (?, ?, ?)')
    .run(scope.tenantId, scope.accountId, scope.agentId);
  const directory =
    'pa-' +
    createHash('sha256')
      .update(JSON.stringify([scope.tenantId, scope.accountId, scope.agentId]))
      .digest('hex');
  const allocated = await allocateIdentifiedPrivateFile(
    root,
    [directory],
    'pa.sqlite',
    'candidate-operation:' + directory,
    [],
  );
  await layout.close();

  const recovered = await openSqliteV2Layout(root, 'reopen');
  t.after(() => recovered.close());
  const agent = recovered.getAgent(scope);
  assert.deepEqual(agent.files.core.identity, allocated);
  assert.equal(Object.keys(agent.files).length, 5);
  const missing = agent.files.stats.path;
  await recovered.close();
  await unlink(missing);
  await assert.rejects(openSqliteV2Layout(root, 'reopen'), MissingStorageDataError);
  await assert.rejects(access(missing), { code: 'ENOENT' });
});

test('retains released business schema objects and refuses a missing required index', async (t) => {
  const directory = await testDirectory('sqlite-v2-schema-');
  const legacy = await openSqliteStorage({ dataRoot: directory, exclusive: true });
  t.after(() => legacy.close());
  const readObjects = (db) =>
    db
      .prepare(
        `SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
      AND tbl_name NOT IN (SELECT name FROM pragma_table_list WHERE type = 'shadow')`,
      )
      .all();
  const original = await legacy.runSqliteControl(readObjects);
  const root = join(directory, 'candidate');
  const layout = await openSqliteV2Layout(root, 'create');
  t.after(() => layout.close());
  const agent = await layout.ensureAgent(scope);
  const files = [layout.shared, ...sqliteV2AgentDomains.map((domain) => agent.files[domain])];
  const objects = new Map();
  for (const file of files) {
    const records = sqliteV2Files[file.domain].recordTable;
    for (const { name, sql } of readObjects(file.database)) {
      if (name !== records) assert.equal(objects.has(name), false, name);
      objects.set(name, sql.replace(new RegExp(`\\b${records}\\b`, 'g'), 'records'));
    }
  }
  for (const { name, sql } of original) {
    if (name === 'records') {
      for (const { recordTable } of files) assert.equal(objects.get(recordTable), sql, recordTable);
    } else {
      assert.equal(objects.get(name), sql, name);
    }
  }
  agent.files.events.database.exec('DROP INDEX records_inbox_event');
  await layout.close();
  await assert.rejects(openSqliteV2Layout(root, 'reopen'), /records_inbox_event/);
});
