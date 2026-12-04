import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { eventIdFromRequestId } from '@hh/contracts/event-id';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createSqliteMigration } from '../../plugins/storage/sqlite/dist/sqlite/migration.js';
import { openSqliteV2Layout } from '../../plugins/storage/sqlite/dist/v2/layout.js';
import { copySqliteV1LogicalToV2 } from '../../plugins/storage/sqlite/dist/v2/logical-migration.js';
import { testDirectory } from '../support/test-directory.mjs';

const format = { type: 'standard', format: 'sqlite', formatVersion: 1 };
const scope = { tenantId: 'tenant', accountId: 'account', agentId: 'agent' };
const frozenAt = Date.parse('2026-03-05T12:00:00Z');
const oldTime = '2026-03-02T12:00:00Z';

async function migration(t) {
  const root = await realpath(await testDirectory('sqlite-v2-logical-'));
  const v1 = await openSqliteStorage(join(root, 'v1.sqlite'));
  t.after(() => v1.close());
  const source = await createSqliteMigration(v1, format);
  const v2 = await openSqliteV2Layout(join(root, 'v2'), 'create');
  t.after(() => v2.close());
  return { v1, source, v2 };
}

test('the v1 logical adapter routes accounts and PA files, rebuilds FTS, and archives only unreferenced details', async (t) => {
  const { v1, source, v2 } = await migration(t);
  await v1.runSqlite((db) => {
    const record = db.prepare('INSERT INTO records VALUES (?,?,?,?,?,?,?)');
    const set = (agent, collection, id, value) =>
      record.run(scope.tenantId, scope.accountId, agent, collection, id, 7, JSON.stringify(value));
    set('', 'agent_directory_v1', 'directory', {
      agents: [{ accountId: scope.accountId, agentId: 'empty' }],
    });
    set(scope.agentId, 'events', 'event', { evaluation: { batchId: 'referenced' } });
    set(scope.agentId, 'conversation-messages', 'message', {
      eventReference: { decisionBatchId: 'from-message' },
    });
    set(scope.agentId, 'conversation-messages', 'legacy-message', {
      sourceRef: 'event:from-legacy-message',
    });
    set(scope.agentId, 'conversation-work', 'legacy-work', {
      trigger: { kind: 'event', sourceId: 'from-legacy-work' },
    });
    set(scope.agentId, 'conversation-run-details', 'legacy-run', {
      run: { trigger: { kind: 'event', sourceId: 'from-legacy-run' } },
    });
    set(scope.agentId, 'conversation-work-requests', 'frozen-request', {
      context: { runTrigger: { kind: 'event', sourceId: 'from-frozen-request' } },
    });
    const pending = eventIdFromRequestId('request-in-queue');
    set(scope.agentId, 'event_queue', pending, { state: 'pending', eventId: pending });
    for (const id of [
      'archive',
      'referenced',
      'from-frozen-request',
      'from-legacy-message',
      'from-legacy-run',
      'from-legacy-work',
      'from-message',
      'pending',
      'boundary',
      'unknown',
    ]) {
      set(scope.agentId, 'event_batches', id, {
        evaluatedAt: id === 'boundary' ? '2026-03-04T12:00:00Z' : oldTime,
        input: { events: [{ event: { request_id: id === 'pending' ? 'request-in-queue' : id } }] },
        result: id === 'unknown' ? null : { events: [] },
      });
      set(scope.agentId, 'event_requests', id, { result: 'body' });
    }
    set(scope.agentId, 'event_requests', 'unmatched', { result: 'unpaired source' });
    db.prepare(
      'INSERT INTO model_usage(tenant,account,agent,id,occurred_at,sequence,scenario,session_id,title) VALUES(?,?,?,?,?,?,?,?,?)',
    ).run(
      scope.tenantId,
      scope.accountId,
      'stats-only',
      'usage',
      oldTime,
      9007199254740995n,
      'test',
      'session',
      'Title',
    );
    db.prepare('INSERT INTO prompt_captures VALUES(?,?,?,?,?,?,?,?,?,?)').run(
      scope.tenantId,
      scope.accountId,
      'stats-only',
      'owner',
      'capture',
      'observation',
      oldTime,
      'fixture',
      '{}',
      new Uint8Array([0, 1, 255]),
    );
    db.exec(`
      INSERT INTO prompt_captures
      SELECT tenant, account, agent, principal, 'empty-capture', observation_id,
        captured_at, source, sections, X'' FROM prompt_captures WHERE id = 'capture'
    `);
    db.prepare(
      'INSERT INTO memory_recent_jsonl_imports(id,tenant,account,agent,import_key_hash) VALUES(?,?,?,?,?)',
    ).run('import', scope.tenantId, scope.accountId, scope.agentId, 'key');
    db.prepare(
      'INSERT INTO memory_recent_jsonl_chunks(row_id,import_id,tenant,account,agent,line,part,body,role,indexed_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(
      242,
      'import',
      scope.tenantId,
      scope.accountId,
      scope.agentId,
      1,
      1,
      'memory needle',
      'user',
      1,
    );
    db.prepare('INSERT INTO memory_recent_jsonl_fts(rowid,search_text) VALUES(?,?)').run(
      242,
      'memory needle',
    );
    db.exec("UPDATE sqlite_sequence SET seq=300 WHERE name='memory_recent_jsonl_chunks'");
    db.prepare('INSERT INTO account_avatars VALUES(?,?,CAST(? AS TEXT))').run(
      scope.tenantId,
      scope.accountId,
      new Uint8Array([65, 0, 255]),
    );
  });

  const report = await copySqliteV1LogicalToV2(v2, source, { frozenAt });
  assert.equal(report.sourceSchema, 35);
  assert.equal(v2.listAgents().length, 3);
  assert.ok(v2.getAgent({ ...scope, agentId: 'empty' }));
  const { events, memory } = v2.getAgent(scope).files;
  const selected = (name) =>
    events.database
      .prepare('SELECT id FROM event_records WHERE collection=? ORDER BY id')
      .all(name)
      .map(({ id }) => id);
  assert.deepEqual(selected('event_batches'), [
    'boundary',
    'from-frozen-request',
    'from-legacy-message',
    'from-legacy-run',
    'from-legacy-work',
    'from-message',
    'pending',
    'referenced',
    'unknown',
  ]);
  assert.deepEqual(selected('event_requests'), [
    'boundary',
    'from-frozen-request',
    'from-legacy-message',
    'from-legacy-run',
    'from-legacy-work',
    'from-message',
    'pending',
    'referenced',
    'unknown',
    'unmatched',
  ]);
  assert.equal(
    report.datasets.find((dataset) => dataset.partition === 'event_batches').archived,
    1,
  );
  assert.equal(
    report.datasets.find((dataset) => dataset.partition === 'event_requests').archived,
    1,
  );

  const usage = v2.getAgent({ ...scope, agentId: 'stats-only' }).files.stats.database;
  const sequence = usage.prepare('SELECT sequence FROM model_usage');
  sequence.setReadBigInts(true);
  assert.equal(sequence.get().sequence, 9007199254740995n);
  const capture = usage.prepare("SELECT hex(body) AS body FROM prompt_captures WHERE id='capture'");
  assert.equal(capture.get().body, '0001FF');
  const emptyCapture = usage
    .prepare(
      "SELECT typeof(body) AS kind, length(body) AS size FROM prompt_captures WHERE id='empty-capture'",
    )
    .get();
  assert.equal(emptyCapture.kind, 'blob');
  assert.equal(emptyCapture.size, 0);
  assert.equal(
    memory.database
      .prepare(
        "SELECT rowid FROM memory_recent_jsonl_fts WHERE memory_recent_jsonl_fts MATCH 'needle'",
      )
      .get().rowid,
    242,
  );
  assert.equal(
    memory.database
      .prepare("SELECT seq FROM sqlite_sequence WHERE name='memory_recent_jsonl_chunks'")
      .get().seq,
    300,
  );
  assert.equal(
    v2.shared.database
      .prepare('SELECT hex(CAST(data_url AS BLOB)) AS bytes FROM account_avatars')
      .get().bytes,
    '4100FF',
  );
  await assert.rejects(
    copySqliteV1LogicalToV2(v2, source, { frozenAt }),
    /migration_target_not_empty/,
  );
});

test('unknown legacy data stops migration before reporting a publishable result', async (t) => {
  const { v1, source, v2 } = await migration(t);
  await v1.runSqlite((db) =>
    db
      .prepare('INSERT INTO records VALUES (?,?,?,?,?,?,?)')
      .run(scope.tenantId, scope.accountId, scope.agentId, 'unmapped', 'id', 1, '{}'),
  );
  await assert.rejects(
    copySqliteV1LogicalToV2(v2, source, { frozenAt }),
    /storage_v2_unmapped_collection/,
  );
});

test('schema 34 without the guest-space dataset imports into the v2 schema', async (t) => {
  const { v1, source, v2 } = await migration(t);
  await v1.runSqlite((db) => {
    db.exec('DROP TABLE local_guest_spaces; PRAGMA user_version=34');
    db.prepare('INSERT INTO records VALUES (?,?,?,?,?,?,?)').run(
      scope.tenantId,
      scope.accountId,
      scope.agentId,
      'conversation-messages',
      'old',
      1,
      '{}',
    );
  });
  const report = await copySqliteV1LogicalToV2(v2, source, { frozenAt });
  assert.equal(report.sourceSchema, 34);
  assert.equal(
    v2
      .getAgent(scope)
      .files.conversations.database.prepare('SELECT count(*) AS n FROM conversation_records')
      .get().n,
    1,
  );
  assert.equal(
    v2.shared.database.prepare('SELECT count(*) AS n FROM local_guest_spaces').get().n,
    0,
  );
});
