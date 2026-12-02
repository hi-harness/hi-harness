import { redact, redactText } from '../dist/redact.js';
import assert from 'node:assert/strict';
import test from 'node:test';

test('nested credentials are masked while evidence structure and ordinary text survive', () => {
  const source = {
    event: 'handoff',
    detail: [{ access_token: 'private-a', Cookie: 'private-b', duration: 5 }],
  };
  assert.deepEqual(redact(source), {
    event: 'handoff',
    detail: [{ access_token: '[REDACTED]', Cookie: '[REDACTED]', duration: 5 }],
  });
  assert.equal(source.detail[0].access_token, 'private-a');
});

test('tokens embedded in free-text evidence do not escape key-based redaction', () => {
  const redacted = redactText(
    'call failed: Bearer secret.token.123; retry=0; api_key="private-key"',
  );
  assert.doesNotMatch(redacted, /secret\.token|private-key/);
  assert.match(redacted, /call failed/);
  assert.match(redacted, /retry=0/);
});
