import assert from 'node:assert/strict';
import test from 'node:test';
import { testDirectory } from '../support/test-directory.mjs';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';

test('opening a current schema supplies its missing conversation and event indexes', async (t) => {
  const dataRoot = await testDirectory('hh-indexes-');
  const initial = await openSqliteStorage({ dataRoot });
  assert.equal(initial.schemaVersion, 35);
  await initial.runSqlite((db) =>
    db.exec('DROP INDEX records_chat_message_seq; DROP INDEX records_inbox_event'),
  );
  await initial.close();
  const reopened = await openSqliteStorage({ dataRoot });
  t.after(() => reopened.close());
  const indexes = await reopened.runSqlite((db) =>
    db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='index' AND name IN ('records_chat_message_seq','records_inbox_event') ORDER BY name",
      )
      .all(),
  );
  assert.deepEqual(
    indexes.map((row) => row.name),
    ['records_chat_message_seq', 'records_inbox_event'],
  );
});
