import { createChatClient } from '../../packages/client-sdk/dist/index.js';
import { transport } from './transport.mjs';

// Exercise the user's explicit Goal creation action, including public readback.
export async function execute(handle, { goal }, { capture, window }) {
  const chat = createChatClient(transport(handle));
  const before = await chat.goals();
  if (before.items.length || before.nextCursor) throw Error('Expected an empty account');
  const { goalId } = await chat.followGoal(goal);
  capture({ goalId });
  const accepted = performance.now();
  const page = await chat.goals();
  const latencyMs = performance.now() - accepted;
  return {
    observation: {
      complete: !page.nextCursor,
      latencyMs,
      onTime: latencyMs <= window.deadlineMs,
      goalId,
      goals: page.items.map(({ goalId, title, description }) => ({ goalId, title, description })),
    },
    usage: { operations: [], complete: true },
  };
}
