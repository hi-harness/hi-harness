import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createChatClient } from '../../packages/client-sdk/dist/index.js';
import { transport } from './transport.mjs';

export async function execute(handle, { text }, { window, signal, capture }) {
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
  capture(receipt);
  let run;
  while (performance.now() - accepted < window.observeUntilMs) {
    const snapshot = await chat.get(conversationId);
    run = snapshot.runs?.find(
      (r) => r.trigger.kind === 'human' && r.trigger.messageId === message.id,
    );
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
    } catch {
      usage = { complete: false, operations: [] };
    }
  }
  return { observation, usage };
}
