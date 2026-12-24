import { diagnostic } from '../core/diagnostics.mjs';
import { recordRun, recordUsage } from './run-trace.mjs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createChatClient } from '@hi-harness/client-sdk';
import { transport } from './transport.mjs';

export async function execute(handle, { text }, { window, signal, capture, trace }) {
  const chat = createChatClient(transport(handle));
  const before = await chat.goals();
  if (before.nextCursor || before.items.length) throw Error('Expected a fresh account');
  const { conversationId } = await chat.main(handle.profileId);
  const clientId = randomUUID();
  const startDate = new Date().toISOString().slice(0, 10);
  const sent = await chat.send(conversationId, text, clientId);
  const message = sent.messages.find((m) => m.clientMessageId === clientId);
  if (!message?.id) throw Error('Missing message receipt');
  const accepted = performance.now();
  const receipt = { conversationId, messageId: message.id };
  trace?.('message.accepted', receipt);
  capture(receipt);
  let run, previous;
  while (performance.now() - accepted < window.observeUntilMs) {
    const snapshot = await chat.get(conversationId);
    run = snapshot.runs?.find(
      (r) => r.trigger.kind === 'human' && r.trigger.messageId === message.id,
    );
    if (run) {
      const { runId, sessionId, status, toolCalls, failedToolCalls } = run;
      const state = JSON.stringify([runId, status, toolCalls, failedToolCalls]);
      if (state !== previous)
        trace?.('run.observed', {
          ...receipt,
          runId,
          sessionId,
          status,
          toolCalls,
          failedToolCalls,
          sourceTime: run.endedAt ?? run.startedAt,
        });
      previous = state;
    }
    if (run?.endedAt) break;
    await delay(250, undefined, { signal });
  }
  const page = await chat.goals();
  const latencyMs = performance.now() - accepted;
  const observation = {
    ...receipt,
    runId: run?.runId,
    status: run?.status,
    latencyMs,
    complete: Boolean(run?.endedAt) && !page.nextCursor,
    onTime: latencyMs <= window.deadlineMs,
    goals: page.items.map(({ goalId, title }) => ({ goalId, title })),
  };
  trace?.('goals.read', {
    stage: 'task',
    runId: run?.runId,
    latencyMs,
    onTime: observation.onTime,
    count: page.items.length,
    complete: !page.nextCursor,
  });
  for (const { goalId } of page.items)
    trace?.('goal.visible', { stage: 'goal-create', goalId, runId: run?.runId });
  capture(observation);
  let usage;
  if (run) {
    try {
      const { items, hasMore } = await chat.modelUsageOperations({
        startDate,
        endDate: new Date().toISOString().slice(0, 10),
        utcOffsetMinutes: 0,
      });
      const operations = items
        .filter((op) => op.id === 'run:' + run.runId)
        .map(({ id, model, usage, calls }) => ({
          id,
          model,
          usage,
          calls: calls?.map(({ id, status, usage }) => ({ id, status, usage })),
        }));
      usage = { operations, complete: !hasMore && operations.length === 1 };
    } catch (error) {
      trace?.('usage.failed', { runId: run.runId, ...diagnostic(error) });
      usage = { complete: false, operations: [] };
    }
  }
  if (trace && run) {
    recordUsage(trace, run.runId, usage);
    await recordRun(handle, receipt, run, trace);
  } else if (!run) trace?.('run.unavailable', { ...receipt, reason: 'missing_run' });
  return { observation, usage };
}
