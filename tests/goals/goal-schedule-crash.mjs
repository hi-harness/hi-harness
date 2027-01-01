import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { createSchedulerService } from '../../packages/scheduler/dist/index.js';
import { createGoalToolService } from '../../packages/tools/dist/index.js';
import { createGoalDefaultSchedules } from '../../apps/runtime-service/dist/bootstrap/goals/goal-default-schedules.js';
import { createScheduledConversationRouting } from '../../apps/runtime-service/dist/bootstrap/events/event-processing.js';

const [root, phase, args] = process.argv.slice(2);
const { context, goalInput } = JSON.parse(args);
const storage = await openSqliteStorage({ dataRoot: root });
const conversations = createConversationService({
  storage,
  runtimeProfileId: 'test',
  authorizeDispatch: async () => {},
});
const scheduler = createSchedulerService({
  storage,
  ingest: async () => assert.fail('Unexpected delivery'),
  ...createScheduledConversationRouting(storage, conversations),
});
const defaults = createGoalDefaultSchedules({
  storage,
  conversations,
  goalsRoot: join(root, 'goals'),
  scheduler: {
    ...scheduler,
    async create(...args) {
      await scheduler.create(...args);
      // Lose the first scheduler acknowledgement while recovering the original creation.
      process.exit(43);
    },
  },
});
await defaults.resume(context);
assert.equal(phase, 'create', 'Recovery never attempted to create the first plan');
const { conversationId } = await conversations.main(context);
const tools = createGoalToolService(storage, {
  async onGoalCreated(ctx, goalId) {
    assert.equal((await storage.goals.get(ctx.scope, goalId))?.state, 'active');
    // Do not run the installation hook or any shutdown handlers.
    process.exit(42);
  },
});
await tools.invoke(context, {
  name: 'goals_create',
  input: { ...goalInput, homeConversationId: conversationId },
  origin: { conversationId, runId: 'fixture' },
  runId: 'fixture',
  callId: 'create',
});
assert.fail('Goal creation never reached the post-commit callback');
