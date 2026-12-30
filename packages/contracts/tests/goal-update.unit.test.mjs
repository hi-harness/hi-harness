import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveProgressEmoji, validateProgressEmoji } from '../dist/index.js';

test('progress accepts one RGI emoji and preserves the risk indicator', () => {
  assert.equal(validateProgressEmoji('👩‍💻'), '👩‍💻');
  assert.equal(validateProgressEmoji('🚀🚀'), undefined);
  assert.equal(resolveProgressEmoji('risk', '🚀'), '⚠️');
});

test('progress loads and uses default emoji when Unicode sets are unavailable', async (t) => {
  const NativeRegExp = RegExp;
  t.mock.method(globalThis, 'RegExp', function (pattern, flags) {
    if (flags?.includes('v')) throw new SyntaxError('Invalid flags');
    return new NativeRegExp(pattern, flags);
  });

  const progress = await import('../dist/goal-update.js?without-unicode-sets');
  assert.equal(progress.validateProgressEmoji('🚀'), undefined);
  assert.equal(progress.resolveProgressEmoji('update', '🚀'), '📌');
  assert.equal(progress.resolveProgressEmoji('insight', '🚀'), '💡');
  assert.equal(progress.resolveProgressEmoji('risk', '🚀'), '⚠️');
});
