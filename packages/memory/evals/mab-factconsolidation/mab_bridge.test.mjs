import assert from 'node:assert/strict';
import test from 'node:test';
import { extractPreRecallClauses, roundRobinMergeIds } from '../../dist/generation.js';
import { compactExistingContext } from '../../dist/generation-service.js';
import { BridgeSession, parseFactLines } from './mab_bridge.mjs';

function makeMemory(id, title, content, createdAt) {
  return {
    memoryId: id,
    batchId: 'b0',
    createdAt,
    origin: 'memory-compress',
    type: 'observation',
    title,
    content,
    certainty: 'confirmed',
    confidence: 0.9,
    applicability: 'user',
    evidence: [{ sourceId: `src-${id}`, quote: content }],
    sources: [],
    originalTime: null,
    occurredAt: null,
    validFrom: null,
    validTo: null,
    uncertainty: null,
  };
}

test('parseFactLines preserves sequential markers and stray internal numbers', () => {
  const raw =
    'Here is a list of facts:\n0. 2004 NBA Draft is associated with basketball.\n1. Nick Rimando plays goalkeeper.\n2. Version 1.0 was released.\n';
  assert.deepEqual(parseFactLines(raw), [
    '0. 2004 NBA Draft is associated with basketball.',
    '1. Nick Rimando plays goalkeeper.',
    '2. Version 1.0 was released.',
  ]);
});

test('compactExistingContext prioritizes hybrid relatedIds and ignores JSON metadata keys under 48KB budget', () => {
  const oldTarget = makeMemory(
    'old-target',
    'Home',
    'Seattle apartment near Lake Union.',
    '2026-01-01T00:00:00.000Z',
  );
  // 160 newer distractors containing words like "conversationId" / "session" / "user" and generic "portland" noise
  const distractors = Array.from({ length: 160 }, (_, i) =>
    makeMemory(
      `d-${i}`,
      `Note ${i}`,
      `Generic session user record conversationId filler ${i} `.repeat(3),
      `2026-02-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
    ),
  );
  const existing = {
    memories: [oldTarget, ...distractors],
    superseded: {},
    conflicts: [],
    promotedIds: [],
    user: '',
    promotionEnabled: false,
    attentionSources: [],
    ignoreSources: [],
  };
  const input = {
    environment: { now: '2026-03-01T00:00:00Z', timezone: 'UTC', user: '', goals: [] },
    events: [],
    sessions: [
      {
        conversationId: 'c-new',
        messages: [
          {
            sourceId: 'm-new',
            sourceTime: '2026-03-01T00:00:00Z',
            receivedAt: '2026-03-01T00:00:00Z',
            timezone: 'UTC',
            role: 'user',
            origin: 'session',
            preferenceEligible: true,
            text: 'Relocated to Portland and opened a new water utility account.',
          },
        ],
      },
    ],
  };

  // Without relatedIds, pure lexical + createdAt drops oldTarget out of 48KB
  const withoutRelated = compactExistingContext(existing, input, [], []);
  assert.ok(Buffer.byteLength(JSON.stringify(withoutRelated), 'utf8') <= 48_000);
  assert.equal(
    withoutRelated.memories.some((m) => m.memoryId === 'old-target'),
    false,
  );

  // With hybrid relatedIds, oldTarget is preserved at the front under the same 48KB budget
  const withRelated = compactExistingContext(existing, input, [], ['old-target']);
  assert.ok(Buffer.byteLength(JSON.stringify(withRelated), 'utf8') <= 48_000);
  assert.equal(withRelated.memories[0].memoryId, 'old-target');
});

test('BridgeSession executes full C4a -> C4b -> C4c funnel with SQLite and local ONNX embedding', async () => {
  const session = new BridgeSession();
  const initRes = await session.init({
    contextId: 'test-bridge',
    preRecallMode: 'hybrid',
    preRecallLimit: 12,
    timestampMode: 'logical_day',
    disableAgeWeight: true,
    batchSize: 2,
    messagesPerBatch: 2,
    embeddingMode: 'local-onnx',
    llmMode: 'mock',
  });
  try {
    assert.equal(initRes.ok, true);
    assert.equal(initRes.embedding, 'towing/gte-small-zh');

    session.memorize(
      [
        '0. Nick Rimando plays the position of goalkeeper.',
        '1. Germany is located in the continent of Europe.',
        '2. The capital of United Kingdom is London.',
        '3. Nick Rimando plays the position of flanker.',
      ].join('\n'),
    );
    await session.flush();
    const queryRes = await session.query({
      query: 'What position does Nick Rimando play?',
      topK: 5,
      order: 'chronological',
      queryId: 'q1',
    });
    const statsRes = await session.stats();

    assert.equal(queryRes.ok, true);
    assert.ok(
      queryRes.contents.some((c) => c.includes('flanker')),
      'New fact (flanker) must be recalled',
    );
    assert.equal(
      queryRes.contents.some((c) => c.includes('goalkeeper')),
      false,
      'Conflicted old fact (goalkeeper) must be deleted (<0.3) and absent from Top-K',
    );
    assert.ok(statsRes.traces.c4a.length >= 2, 'C4a traces recorded per batch');
    assert.ok(
      statsRes.traces.c4b.some((ev) => ev.targetResults.some((t) => t.deletedByThreshold)),
      'C4b trace recorded conflict deletion',
    );
    assert.equal(statsRes.traces.c4c.length, 1, 'C4c recall trace recorded');
  } finally {
    await session.close();
  }
});

test('extractPreRecallClauses avoids 180-char message truncation and roundRobinMergeIds prevents cross-clause crowding', () => {
  const longMessage = [
    '0. ' + 'A'.repeat(180) + ' first sentence.',
    '1. Charles Darwin is married to Amala Paul.',
  ].join('\n');
  const clauses = extractPreRecallClauses(
    [
      {
        messages: [
          { sourceId: 'm1', role: 'user', text: longMessage, sourceTime: '2026-01-01T00:00:00Z' },
        ],
      },
    ],
    [],
  );
  assert.equal(clauses.length, 2);
  assert.ok(clauses[1].includes('Charles Darwin is married to Amala Paul.'));

  const merged = roundRobinMergeIds(
    [
      ['noise-1', 'noise-2', 'other-a'],
      ['noise-1', 'noise-2', 'other-b'],
      ['target-old', 'other-c'],
    ],
    4,
  );
  assert.deepEqual(merged, ['noise-1', 'target-old', 'noise-2', 'other-c']);
});
