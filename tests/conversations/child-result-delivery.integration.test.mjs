import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { createSubagentResults } from '../../apps/runtime-service/dist/bootstrap/conversations/subagent-results.js';
import { createWorkspaceReader } from '../../apps/runtime-service/dist/bootstrap/workspace-read.js';
import { createWorkspaceReadToolService } from '../../packages/tools/dist/index.js';
const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'pa' },
  principalId: 'a',
  requestId: 'test',
  traceId: 'test',
};
async function fixture(t) {
  const directory = await mkdtemp(tmpdir() + '/hh-subagent-');
  const storage = await openSqliteStorage({ dataRoot: directory });
  const queue = createConversationService({
    storage,
    runtimeProfileId: 'test',
    authorizeDispatch: async () => {},
  });
  const main = await queue.main(context);
  let result = null;
  let bridge;
  const options = {
    storage,
    conversations: queue,
    directory: directory + '/results',
    runtimes: { readSubagentResult: async () => result },
    onError: () => {},
  };
  bridge = createSubagentResults(options);
  const tool = createWorkspaceReadToolService({
    read: createWorkspaceReader({
      workspace: async () => directory + '/pa',
      goals: storage.goals,
      goalsRoot: directory + '/goals',
      subagentResultsRoot: options.directory,
    }),
  });
  t.after(async () => {
    await bridge.close();
    await queue.close();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    storage,
    queue,
    options,
    readResult: (path, caller = context) =>
      tool.invoke(caller, {
        name: 'workspace_read',
        input: { path },
        callId: 'read-result',
        runId: 'parent-run',
      }),
    get bridge() {
      return bridge;
    },
    setResult: (r) => {
      result = r;
    },
    activity: {
      profileId: 'codex',
      conversationId: main.conversationId,
      parentThreadId: 'parent',
      childThreadId: 'child',
      activityId: 'started',
      kind: 'started',
    },
    restart: async () => {
      await bridge.close();
      bridge = createSubagentResults(options);
    },
  };
}
test('a crash after queue admission retries the persisted result with the same idempotency key', async (t) => {
  const f = await fixture(t);
  await f.bridge.close();
  let first = true;
  const bridge = createSubagentResults({
    ...f.options,
    conversations: {
      ...f.queue,
      deliver: async (...args) => {
        const receipt = await f.queue.deliver(...args);
        if (first) {
          first = false;
          throw Error('lost receipt');
        }
        return receipt;
      },
    },
  });
  t.after(() => bridge.close());
  f.setResult({ nativeId: 'one', status: 'completed', text: 'Durable result' });
  await bridge.observe(context, { ...f.activity, kind: 'completed' });
  const pending = await f.storage.transaction(context, (tx) =>
    tx.list('runtime-subagent-results', { limit: 100 }),
  );
  assert.equal(pending.items[0].value.pending, true);
  await bridge.resume(context);
  assert.equal((await f.queue.snapshot(context)).turns.length, 1);
});

test('persisted receipts are not drained under a different principal or account', async (t) => {
  const f = await fixture(t);
  await f.bridge.observe(context, f.activity);
  f.setResult({ nativeId: 'one', status: 'completed', text: 'private result' });
  await f.bridge.resume({ ...context, principalId: 'other' });
  await f.bridge.resume({ ...context, scope: { ...context.scope, accountId: 'other' } });
  assert.equal((await f.queue.snapshot(context)).turns.length, 0);
  await f.bridge.resume(context);
  assert.equal((await f.queue.snapshot(context)).turns.length, 1);
});

test('a child receipt without a current parent stays untouched when recovery resumes', async (t) => {
  const f = await fixture(t);
  await f.bridge.observe(context, { ...f.activity, conversationId: 'missing-parent' });
  const read = t.mock.method(f.options.runtimes, 'readSubagentResult');
  const errors = t.mock.method(f.options, 'onError');
  const receipts = () =>
    f.storage.transaction(context, (tx) => tx.list('runtime-subagent-results', { limit: 100 }));
  const before = await receipts();
  await f.bridge.resume(context);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(f.bridge.isIdle(), true);
  assert.deepEqual(await receipts(), before);
});

test('marks missing child result (not_found) as not pending and stops retrying', async (t) => {
  const { ApplicationError } = await import('@hh/contracts');
  const f = await fixture(t);
  t.mock.method(f.options.runtimes, 'readSubagentResult', async () => {
    throw new ApplicationError('not_found', 'Missing local child thread');
  });
  const errors = t.mock.method(f.options, 'onError');
  await f.bridge.observe(
    { ...context, delegationRef: 'req-1' },
    { ...f.activity, kind: 'completed', activityId: 'done' },
  );
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(f.bridge.isIdle(), true);
  const rows = await f.storage.transaction(context, (tx) =>
    tx.list('runtime-subagent-results', { limit: 100 }),
  );
  assert.equal(rows.items.length, 1);
  assert.equal(rows.items[0].value.pending, false);
});
