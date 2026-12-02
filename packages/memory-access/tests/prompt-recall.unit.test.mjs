import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryAccessPlugin } from '../dist/index.js';

async function promptTransform(search) {
  let transform;
  await createMemoryAccessPlugin({ search }).create({
    signal: new AbortController().signal,
    request: {
      scope: { tenantId: 't', accountId: 'a', agentId: 'pa' },
      principalId: 'p',
      requestId: 'turn',
    },
    tools: { register() {} },
    prompts: {
      transform(handler) {
        transform = handler;
      },
    },
  });
  return transform;
}

test('a failed optional recall preserves the prompt and reports unavailable memory', async () => {
  const transform = await promptTransform(async () => {
    throw Error('offline');
  });
  const result = await transform({ text: 'Continue the plan', recallInput: { text: 'the plan' } });
  assert.equal(result.text, 'Continue the plan');
  assert.equal(result.memoryRecall.partial, true);
  assert.equal(result.memoryRecall.reason, 'memory_recall_unavailable');
});

test('two prompt views of one input reuse its pending lookup and retain the source reference', async () => {
  const reply = Promise.withResolvers();
  let lookups = 0;
  const transform = await promptTransform(() => {
    lookups++;
    return reply.promise;
  });
  const recallInput = { text: 'the plan' };
  const first = transform({ text: 'Initial', recallInput });
  const continued = transform({ text: 'Continue', recallInput });
  reply.resolve({
    items: [{ content: 'Use the approved plan', readPath: 'plan.md' }],
    partial: false,
  });
  const [a, b] = await Promise.all([first, continued]);
  assert.equal(lookups, 1);
  assert.deepEqual(a.memoryRecall.items, [
    { content: 'Use the approved plan', readPath: 'plan.md' },
  ]);
  assert.deepEqual(b.memoryRecall, a.memoryRecall);
});
