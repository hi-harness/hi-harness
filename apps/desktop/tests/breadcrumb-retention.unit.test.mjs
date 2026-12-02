import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecentBreadcrumbs } from '../../../distributions/local-host/dist/breadcrumbs.js';

test('recent trace stays below 64 entries and 32 KiB during a flood; excludes bodies and expires out-of-order entries', () => {
  let now = Date.now();
  const trace = createRecentBreadcrumbs(() => now);
  trace.add({
    at: new Date(now).toISOString(),
    source: 'ui',
    phase: 'view',
    page: 'activity',
    targetId: 'selected',
  });
  for (let i = 0; i < 10_000; i++) {
    trace.add({
      at: new Date(now - (i % 1000)).toISOString(),
      source: 'activity',
      phase: 'decision_evaluated',
      eventId: String(i),
      batchId: '判'.repeat(128),
      targetId: '目'.repeat(128),
      scope: { tenantId: '租'.repeat(128), accountId: '账'.repeat(128), agentId: '智'.repeat(128) },
      body: 'PRIVATE_EVENT_BODY',
      judgment: 'PRIVATE_JUDGMENT',
      input: 'PRIVATE_INPUT',
    });
  }
  const snapshot = trace.snapshot();
  assert.ok(snapshot.entries.length <= 64);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 32 * 1024);
  assert.ok(snapshot.dropped > 0);
  assert.equal(snapshot.view.page, 'activity');
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_/);
  now += 301_000;
  assert.equal(trace.snapshot().entries.length, 0);
  assert.equal(trace.snapshot().view.page, 'activity', 'last known view survives idle time');
  trace.clear();
  assert.equal(trace.snapshot().view, undefined);
  assert.equal(trace.snapshot().dropped, 0);
});
