import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewConflictPreferences } from '../dist/conflict-preferences.js';

test('an invalid previous source time skips conflict review before collecting veto evidence', async () => {
  const now = '2026-12-07T17:00:00Z';
  function note(sourceId, text, sourceTime) {
    return {
      origin: 'memory-compress',
      type: 'user',
      applicability: 'user',
      certainty: 'confirmed',
      content: text,
      evidence: [{ sourceId, quote: text }],
      sources: [
        { sourceId, text, sourceTime, origin: 'session', role: 'user', preferenceEligible: true },
      ],
    };
  }
  const previous = note('old', 'I like violet ink and dotted paper.', 'invalid');
  const addition = note('new', 'I now prefer copper ink.', now);
  const background = note('earlier', 'I like lined paper.', '2026-12-01T12:00:00Z');
  const result = await reviewConflictPreferences(
    { contextWindow: 128_000, generate: () => assert.fail('unexpected model request') },
    {},
    { now, timezone: 'UTC' },
    previous,
    addition,
    addition.sources,
    background.sources,
    [],
    () => assert.fail('invalid dates must not consume the review budget'),
  );
  assert.equal(result, undefined);
});
