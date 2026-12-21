import assert from 'node:assert/strict';
import test from 'node:test';
import { invokeTool, tools } from '../dist/tools.js';

function patterns(schema) {
  if (!schema || typeof schema !== 'object') return [];
  return [
    ...(typeof schema.pattern === 'string' ? [schema.pattern] : []),
    ...Object.values(schema).flatMap(patterns),
  ];
}

// Antigravity validates tool schemas with Go RE2, which rejects \u escapes and lookarounds.
test('Feishu tool schemas only use regexes that Go RE2 can parse', () => {
  const found = tools.flatMap((tool) => patterns(tool.inputSchema));
  assert.ok(found.some((pattern) => pattern.includes('\\x00-\\x1f\\x7f')));
  for (const pattern of found) assert.doesNotMatch(pattern, /\\u[0-9a-fA-F]{4}|\(\?[!=<]/);
});

test('Feishu mail send still rejects malformed addresses and accepts valid ones', async () => {
  const input = { subject: 'Hi', text: 'Hello', idempotencyKey: 'key' };
  const send = (to) =>
    invokeTool(
      {
        loadCheckpoint: async () => {
          throw new Error('passed validation');
        },
      },
      {},
      'feishu_mail_send',
      { ...input, to },
      async () => ({}),
      () => {},
    );
  for (const address of ['a..b@x.com', '.a@x.com', 'a.@x.com'])
    await assert.rejects(send([address]), /invalid_input/);
  await assert.rejects(send(['a@x.com', 'a.b+c@example.co.uk']), /passed validation/);
});
