import assert from 'node:assert/strict';
import test from 'node:test';
import { mailbox, mailSendSchema } from '../dist/mail.js';
import { parse, tools } from '../dist/tools.js';

function patterns(schema) {
  if (!schema || typeof schema !== 'object') return [];
  return [
    ...(typeof schema.pattern === 'string' ? [schema.pattern] : []),
    ...Object.values(schema).flatMap(patterns),
  ];
}

// Antigravity validates tool schemas with Go RE2, which rejects \u escapes and lookarounds.
test('DingTalk tool schemas only use regexes that Go RE2 can parse', () => {
  const found = tools.flatMap((tool) => patterns(tool.inputSchema));
  assert.ok(found.some((pattern) => pattern.includes('\\x00-\\x1f\\x7f')));
  for (const pattern of found) assert.doesNotMatch(pattern, /\\u[0-9a-fA-F]{4}|\(\?[!=<]/);
});

test('DingTalk mail schemas still reject malformed addresses and accept valid ones', () => {
  const input = { subject: 'Hi', text: 'Hello', idempotencyKey: 'key' };
  for (const address of ['a..b@x.com', '.a@x.com', 'a.@x.com']) {
    assert.throws(() => parse(mailbox.optional(), address), /invalid_input/);
    assert.throws(() => parse(mailSendSchema, { ...input, to: [address] }), /invalid_input/);
  }
  assert.equal(parse(mailbox.optional(), 'a@x.com'), 'a@x.com');
  assert.equal(
    parse(mailSendSchema, { ...input, to: ['a.b+c@example.co.uk'] }).to[0],
    'a.b+c@example.co.uk',
  );
});
