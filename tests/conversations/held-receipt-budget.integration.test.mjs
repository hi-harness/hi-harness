import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import {
  createBackgroundBudgetService,
  createModelUsageService,
} from '../../packages/model-usage/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';

const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'agent' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};

test('saving an output receipt cannot claim the pause notification for real background work', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-output-receipt-'));
  let storage, budget, conversations;
  let checks = 0;
  async function open() {
    storage = await openSqliteStorage({ dataRoot });
    budget = createBackgroundBudgetService({ storage, usage: storage.stats.usage });
    conversations = createConversationService({
      storage,
      runtimeProfileId: 'test',
      authorizeDispatch: async () => {},
      canStartBackground(...args) {
        checks++;
        return budget.checkAdmission(...args);
      },
    });
  }
  async function close() {
    await conversations.close();
    await storage.close();
  }
  await open();
  t.after(async () => {
    await close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const { conversationId } = await conversations.main(context);
  const receipt = {
    conversationId,
    clientMessageId: 'output-receipt:request:1',
    sourceRef: 'output-receipt:request',
    displayText: '',
    wake: 'next',
    steer: false,
    trigger: { kind: 'platform', sourceId: 'request', summary: 'Output delivery receipt' },
    text: 'Output was delivered.',
  };
  await createModelUsageService({ store: storage.stats.usage, onError: assert.fail }).record(
    context,
    {
      id: 'prior',
      source: 'background',
      scenario: 'main_chat',
      sessionId: 'prior',
      title: 'Earlier work',
      sequence: 1,
      occurredAt: new Date().toISOString(),
      usage: { inputTokens: 99_999_999, outputTokens: 1 },
    },
  );
  const first = await conversations.deliver(context, receipt);
  assert.equal(first.status, 'held');
  await close();
  await open();
  const retry = await conversations.deliver(context, receipt);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.message.messageId, first.message.messageId);
  assert.equal((await conversations.snapshot(context, conversationId)).turns.length, 0);
  const { cycleStart, pausedThisCycle } = await budget.snapshot(context);
  assert.equal(pausedThisCycle, false);
  assert.equal(await budget.claimPauseNotification(context, cycleStart), false);
  assert.equal(checks, 0);

  const event = { kind: 'event', sourceId: 'check', summary: 'Scheduled check' };
  const start = {
    conversationId,
    clientMessageId: 'event',
    wake: 'now',
    steer: false,
    trigger: event,
    text: 'Check for updates.',
  };
  const queued = await conversations.deliver(context, start);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.turn.reason, 'background_budget_exhausted');
  assert.equal(await budget.claimPauseNotification(context, cycleStart), true);
  assert.equal(await budget.claimPauseNotification(context, cycleStart), false);
});

test('potential steering and event admission still check quota even with deferred wake', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-deferred-check-'));
  const storage = await openSqliteStorage({ dataRoot });
  let checks = 0;
  const queue = createConversationService({
    storage,
    runtimeProfileId: 'test',
    authorizeDispatch: async () => {},
    canStartBackground: async () => {
      checks++;
      return { allowed: false, reason: 'background_paused_by_user' };
    },
  });
  t.after(async () => {
    await queue.close();
    await storage.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const { conversationId } = await queue.main(context);
  const input = {
    conversationId,
    wake: 'next',
    text: 'Deferred event',
    trigger: { kind: 'event', sourceId: 'event', summary: 'Check' },
  };
  await queue.deliver(context, { ...input, clientMessageId: 'can-steer' });
  await queue.deliver(context, {
    ...input,
    clientMessageId: 'event-admission',
    steer: false,
    eventAdmission: { runId: null },
  });
  assert.equal(checks, 2);
  assert.equal((await queue.snapshot(context, conversationId)).turns.length, 0);
});
