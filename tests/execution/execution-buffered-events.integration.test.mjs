import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createExecutionService, executionRunId } from '../../packages/execution/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';

test(
  'buffered run events yield so another turn can dispatch before the backlog drains',
  { timeout: 15_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'hh-execution-buffered-'));
    const storage = await openSqliteStorage({ dataRoot: directory });
    const context = {
      scope: { tenantId: 'fixture', accountId: 'account', agentId: 'pa' },
      principalId: 'alice',
      requestId: 'request',
      traceId: 'trace',
    };
    const owner = { kind: 'conversation', conversationId: 'main' };
    const profile = {
      profileId: 'local',
      kind: 'codex',
      hostId: 'local',
      defaultPermission: 'auto',
    };
    const backlog = 300;
    const firstInput = {
      owner,
      idempotencyKey: 'first',
      runtimeProfileId: 'local',
      runtimeSessionId: 'first-session',
      context: {
        scope: context.scope,
        owner,
        contextId: 'ctx',
        checkpointVersion: 0,
        promptRef: { id: 'chat', version: '1.0.0' },
        instruction: 'First turn',
        sourceRefs: [],
        inputVersions: {},
        tokenBudget: 1000,
      },
    };
    const secondInput = {
      ...firstInput,
      idempotencyKey: 'second',
      runtimeSessionId: 'second-session',
      context: { ...firstInput.context, contextId: 'ctx-2', instruction: 'Second turn' },
    };
    const firstRunId = executionRunId(context, owner, 'first');
    const firstDrained = Promise.withResolvers();
    const secondDispatched = Promise.withResolvers();
    const firstEvents = [];
    let secondScheduled = false;
    let secondSubmit;
    let sends = 0;
    let secondSentBeforeFirstDrained = false;
    let drained = false;

    const adapter = {
      async send(input) {
        sends++;
        if (sends === 2) {
          secondSentBeforeFirstDrained = !drained;
          secondDispatched.resolve();
        }
        return {
          runId: input.runId,
          attemptId: input.attemptId,
          runtimeSessionId: input.runtimeSessionId,
          nativeRunId: 'native-' + input.runId,
        };
      },
      async *observe(handle) {
        yield { nativeRunId: handle.nativeRunId, sequence: 1, type: 'started' };
        if (handle.runId === firstRunId) {
          for (let sequence = 2; sequence <= backlog + 1; sequence++)
            yield {
              nativeRunId: handle.nativeRunId,
              sequence,
              type: 'text',
              itemId: 'backlog',
              mode: 'replace',
              text: 'buffered event ' + sequence,
            };
          yield {
            nativeRunId: handle.nativeRunId,
            sequence: backlog + 2,
            type: 'terminal',
            state: 'succeeded',
          };
          return;
        }
        yield {
          nativeRunId: handle.nativeRunId,
          sequence: 2,
          type: 'terminal',
          state: 'succeeded',
        };
      },
      async interrupt() {
        return { status: 'accepted' };
      },
    };

    let execution;
    const onEvent = async (_context, _owner, runId, event) => {
      if (runId !== firstRunId) return;
      firstEvents.push(event.sequence);
      if (event.sequence === 2 && !secondScheduled) {
        secondScheduled = true;
        setImmediate(() => {
          secondSubmit = execution.submit(context, secondInput);
        });
      }
      if (event.type === 'terminal') {
        drained = true;
        firstDrained.resolve();
      }
    };
    execution = createExecutionService({
      storage,
      runtimes: { list: () => [profile], acquire: async () => adapter },
      onEvent,
    });
    t.after(async () => {
      await execution.close();
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    });

    await execution.submit(context, firstInput);
    const winner = await Promise.race([
      secondDispatched.promise.then(() => 'second'),
      firstDrained.promise.then(() => 'first'),
    ]);
    assert.equal(winner, 'second');
    assert.equal(secondSentBeforeFirstDrained, true);
    await firstDrained.promise;
    await secondSubmit;
    assert.deepEqual(
      firstEvents,
      Array.from({ length: backlog + 2 }, (_, index) => index + 1),
    );
  },
);
