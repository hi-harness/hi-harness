import { compileMemoryInjection } from '../../apps/runtime-service/dist/bootstrap/memory/memory-context.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { compileConversationContext } from '../../packages/context/dist/index.js';
import { createRuntimeConversationService } from '../../packages/conversations/dist/index.js';
import { withGoalContext } from '../../apps/runtime-service/dist/bootstrap/goals/goal-context.js';

const context = {
  scope: { tenantId: 'test', accountId: 'owner', agentId: 'default' },
  principalId: 'owner',
  requestId: 'goal-delta',
  traceId: 'goal-delta',
};

async function eventually(check) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Goal context delivery timed out');
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'hh-goal-delta-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const holds = [];
  const releases = [];
  const steering = [];
  const steerOutcomes = [];
  const workspace = join(root, 'pa');
  await mkdir(workspace);
  const definition = { scope: context.scope, name: 'Original assistant', workspace };
  const userIdentity = 'Account identifier: fixture';
  const adapter = {
    capabilities: async () => ({ supportsCurrentRunSteer: true }),
    async createSession() {
      const session = {
        runtimeSessionId: randomUUID(),
        nativeSessionId: randomUUID(),
        kind: 'codex',
        state: 'ready',
      };
      return session;
    },
    async send(input) {
      return {
        runId: input.runId,
        attemptId: input.attemptId,
        nativeRunId: randomUUID(),
        nativeSessionId: input.runtimeSessionId,
      };
    },
    async *observe(handle) {
      const hold = holds.shift();
      yield { type: 'started', nativeRunId: handle.nativeRunId, sequence: 1 };
      if (hold) {
        const action = await Promise.race([
          hold.promise.then(() => 'finish'),
          hold.compact.promise.then(() => 'compact'),
        ]);
        if (action === 'compact') {
          yield { type: 'context_compacted', nativeRunId: handle.nativeRunId, sequence: 2 };
          hold.compacted.resolve();
          await hold.promise;
        }
      }
      yield {
        type: 'terminal',
        nativeRunId: handle.nativeRunId,
        sequence: 3,
        state: 'succeeded',
      };
    },
    async steer(_handle, instruction) {
      steering.push(instruction);
      const outcome = steerOutcomes.shift();
      if (outcome?.started) outcome.started.resolve();
      const receipt = outcome?.promise ? await outcome.promise : outcome;
      if (receipt instanceof Error) throw receipt;
      return receipt ?? { status: 'accepted' };
    },
    reconcile: async () => ({ state: 'unknown_outcome' }),
    closeSession: async () => {},
  };
  const runtimes = {
    list: () => [{ profileId: 'first', kind: 'codex', hostId: 'local' }],
    acquire: async () => adapter,
  };
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    context: withGoalContext(storage, {
      compile: async (ctx, input) => {
        const pack = await compileConversationContext(ctx, {
          ...input,
          agentDefinition: definition,
          userIdentity,
        });
        const memory = await compileMemoryInjection(ctx, {
          query: input.trigger.text,
          previous: input.previousMemoryContext,
          recalls: [
            {
              source: 'pa',
              partial: false,
              items: [{ content: 'MEMORY_CONTEXT_EVIDENCE', confidence: 0.91 }],
            },
          ],
        });
        return {
          ...pack,
          memoryContext: memory.hashes,
          initialMemoryContext: memory.initialHashes,
          instruction: memory.initialText + pack.instruction,
          continuation: memory.text + pack.continuation,
        };
      },
    }),
    runtimeProfileId: 'first',
    pollIntervalMs: 10,
  });
  t.after(async () => {
    for (const release of releases) release();
    await bundle.close();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const main = await bundle.conversations.main(context);
  let goal = await storage.goals.create(context.scope, {
    ownerPrincipalId: 'owner',
    homeConversationId: main.conversationId,
    title: '评审材料',
    description: '整理有证据的交付结果',
    kind: 'outcome',
    rules: ['只采用已上线结果'],
    doneWhen: ['材料可供用户核对'],
  });
  const conversation = await bundle.conversations.goal(context, {
    goalId: goal.goalId,
    title: goal.title,
  });
  return {
    holdSteer() {
      const gate = { ...Promise.withResolvers(), started: Promise.withResolvers() };
      releases.push(gate.resolve);
      steerOutcomes.push(gate);
      return gate;
    },
    async edit(patch) {
      const result = await storage.goals.update(context.scope, {
        goalId: goal.goalId,
        expectedRevision: goal.revision,
        patch,
      });
      assert.equal(result.status, 'updated');
      goal = result.goal;
    },
    async holdTurn(text) {
      const hold = {
        ...Promise.withResolvers(),
        compact: Promise.withResolvers(),
        compacted: Promise.withResolvers(),
      };
      releases.push(hold.resolve);
      holds.push(hold);
      const receipt = await bundle.conversations.send(context, {
        conversationId: conversation.conversationId,
        text,
        clientMessageId: randomUUID(),
      });
      await eventually(async () =>
        (await bundle.conversations.snapshot(context)).turns.find(
          (turn) => turn.turnId === receipt.turn.turnId && turn.state === 'running',
        ),
      );
      const finish = async () => {
        hold.resolve();
        await eventually(async () =>
          (await bundle.conversations.snapshot(context)).turns.find(
            (turn) => turn.turnId === receipt.turn.turnId && turn.state === 'succeeded',
          ),
        );
      };
      finish.compact = async () => {
        hold.compact.resolve();
        await hold.compacted.promise;
      };
      return finish;
    },
    async deliverSteer(text, wake = 'next') {
      return bundle.conversations.deliver(context, {
        conversationId: conversation.conversationId,
        text,
        clientMessageId: randomUUID(),
        wake,
      });
    },
    async steer(text) {
      const receipt = await this.deliverSteer(text);
      assert.equal(receipt.status, 'steering');
      assert.equal(receipt.message.steering.receipt.status, 'accepted');
      return steering.at(-1);
    },
  };
}

test('accepted receipt arriving after compaction cannot restore the pre-compaction snapshots', async (t) => {
  const f = await fixture(t);
  const finish = await f.holdTurn('ORIGINAL_LATE_RECEIPT_REQUEST');
  await f.edit({ description: 'LATEST_GOAL_AFTER_COMPACTION' });
  const gate = f.holdSteer();
  const pending = f.deliverSteer('IN_FLIGHT_DURING_COMPACTION');
  await gate.started.promise;
  await finish.compact();
  gate.resolve({ status: 'accepted' });
  assert.equal((await pending).message.steering.receipt.status, 'accepted');
  const rebuilt = await f.steer('REBUILD_AFTER_LATE_RECEIPT');
  assert.match(rebuilt, /Current Goal[\s\S]*LATEST_GOAL_AFTER_COMPACTION/);
  assert.match(rebuilt, /只采用已上线结果/);
  assert.match(rebuilt, /Account identifier: fixture/);
  assert.match(rebuilt, /MEMORY_CONTEXT_EVIDENCE/);
  assert.doesNotMatch(
    await f.steer('UNCHANGED_AFTER_LATE_RECEIPT'),
    /Current Goal|Goal state changes|LATEST_GOAL_AFTER_COMPACTION|Account identifier|MEMORY_CONTEXT_EVIDENCE/,
  );
  await finish();
});
