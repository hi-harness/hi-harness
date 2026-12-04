import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createExecutionService } from '../../packages/execution/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';

test(
  'only the owner can interrupt a run, and the cancellation is final after its native terminal event',
  { timeout: 5000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-execution-cancel-'));
    const storage = await openSqliteStorage({ dataRoot: dir });
    const running = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const calls = [];
    const interruptions = [];
    const events = [];
    const adapter = {
      async send({ runId, attemptId }) {
        const handle = { runId, attemptId, nativeSessionId: 'session', nativeRunId: 'native' };
        calls.push(handle);
        return handle;
      },
      async *observe() {
        yield { type: 'started', nativeRunId: 'native', sequence: 1 };
        running.resolve();
        await finish.promise;
        yield { type: 'terminal', state: 'cancelled', nativeRunId: 'native', sequence: 2 };
      },
      async interrupt(handle) {
        interruptions.push(handle);
        return { status: 'accepted' };
      },
    };
    const options = {
      storage,
      runtimes: { list: () => [{ profileId: 'local' }], acquire: async () => adapter },
      onEvent: async (_context, _owner, runId, event) => events.push([runId, event]),
    };
    const execution = createExecutionService(options);
    t.after(async () => {
      finish.resolve();
      await execution.close();
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    });
    const context = {
      scope: { tenantId: 'fixture', accountId: 'account', agentId: 'pa' },
      principalId: 'alice',
      requestId: 'request',
      traceId: 'trace',
    };
    const owner = { kind: 'conversation', conversationId: 'main' };
    const input = {
      owner,
      idempotencyKey: 'message',
      runtimeProfileId: 'local',
      runtimeSessionId: 'session',
      context: {
        scope: context.scope,
        owner,
        contextId: 'ctx',
        checkpointVersion: 0,
        promptRef: { id: 'chat', version: '1.0.0' },
        instruction: 'Read',
        sourceRefs: [],
        inputVersions: {},
        tokenBudget: 1000,
      },
    };
    const { runId } = await execution.submit(context, input);
    await running.promise;
    await assert.rejects(
      execution.cancel({ ...context, principalId: 'bob' }, runId),
      /execution_forbidden/,
    );
    assert.deepEqual(interruptions, []);
    assert.equal((await execution.cancel(context, runId)).state, 'running');
    assert.deepEqual(interruptions, [calls[0]]);
    finish.resolve();
    await execution.close();
    const reopened = createExecutionService(options);
    try {
      assert.equal((await reopened.get(context, runId)).state, 'cancelled');
      assert.equal((await reopened.submit(context, input)).runId, runId);
      assert.equal(calls.length, 1);
      assert.deepEqual(
        events.filter(([, e]) => e.type === 'terminal').map(([id, e]) => [id, e.state]),
        [[runId, 'cancelled']],
      );
    } finally {
      await reopened.close();
    }
  },
);
