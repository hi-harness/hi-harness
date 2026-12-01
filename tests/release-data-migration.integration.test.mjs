import { testDirectory } from './support/test-directory.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openSqliteStorage } from '../packages/storage/dist/sqlite/index.js';
import { createConversationService } from '../packages/conversations/dist/index.js';

const scope = { tenantId: 'tenant', accountId: 'account', agentId: 'agent' };
const context = { scope, principalId: 'owner', requestId: 'migration', traceId: 'migration' };
async function directory(t) {
  const root = await testDirectory('hh-merged-storage-');

  return root;
}
async function legacy(t) {
  const dataRoot = await directory(t);
  await mkdir(join(dataRoot, 'db'));
  const filename = join(dataRoot, 'db', 'pa.sqlite');
  const db = new DatabaseSync(filename);
  db.exec(await readFile(new URL('./fixtures/storage/release-v3.sql', import.meta.url), 'utf8'));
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

test('release chat histories and tool records are adopted once; uncertain runs cannot be retried or cancelled away', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  t.after(() => storage.close());
  const session = {
    sessionId: 's',
    nativeSessionId: 'native-s',
    profileId: 'codex',
    kind: 'codex',
    createdAt: 'now',
  };
  const run = {
    runId: 'r',
    conversationId: 'old-main',
    sessionId: 's',
    trigger: { kind: 'human', messageId: 'm' },
    status: 'running',
    startedAt: 'now',
    messages: [
      {
        id: 'm',
        seq: 10,
        createdAt: 'now',
        role: 'user',
        origin: { kind: 'human', id: 'owner' },
        content: [{ type: 'text', text: 'old question' }],
      },
    ],
  };
  await storage.transaction(context, async (tx) => {
    await tx.put('conversations', {
      id: 'old-main',
      expectedRevision: null,
      value: {
        principalId: 'owner',
        session: {
          runtimeSessionId: 's',
          nativeSessionId: 'native-s',
          kind: 'codex',
          state: 'ready',
        },
        seq: 10,
        snapshot: {
          conversationId: 'old-main',
          purpose: 'main',
          profileId: 'codex',
          kind: 'codex',
          nativeSessionId: 'native-s',
          status: 'running',
          runId: 'r',
          canSend: false,
          messages: [{ id: 'm', role: 'user', text: 'old question', createdAt: 'now' }],
          events: [],
          sessions: [session],
          runs: [{ runId: 'r' }],
        },
      },
    });
    await tx.put('conversation-runs', {
      id: 'r',
      expectedRevision: null,
      value: { principalId: 'owner', run, items: {} },
    });
  });
  const queue = createConversationService({
    storage,
    runtimeProfileId: 'codex',
    authorizeDispatch: async () => {},
  });
  t.after(() => queue.close());
  assert.equal((await queue.main(context)).conversationId, 'old-main');
  const snapshot = await queue.snapshot(context);
  assert.equal(snapshot.messages[0].text, 'old question');
  assert.equal(snapshot.runtimeRuns[0].run.status, 'unknown_outcome');
  const turn = snapshot.turns[0];
  await assert.rejects(
    queue.reconcileTurn(context, 'old-main', turn.turnId),
    /external reconciliation/,
  );
  await assert.rejects(
    queue.cancelTurn(context, 'old-main', turn.turnId),
    /external reconciliation/,
  );
  assert.equal((await queue.snapshot(context)).messages.length, 1);
});
