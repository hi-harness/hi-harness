import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { EventSchema, DecisionInputSchema, BatchReceiptSchema } from '../dist/index.js';

const fixture = JSON.parse(
  await readFile(new URL('../../../tests/fixtures/decision/input.json', import.meta.url), 'utf8'),
);
const sample = () => structuredClone(fixture);

test('source contracts preserve mail/notification payloads and require valid JSON and zoned time', () => {
  for (const { event } of sample().events) assert.deepEqual(EventSchema.parse(event), event);
  for (const invalid of [
    { ...fixture.events[0].event, timestamp: 'yesterday' },
    { ...fixture.events[0].event, timestamp: '2026-02-30T12:00:00Z' },
    { ...fixture.events[0].event, request_id: '' },
    { ...fixture.events[0].event, body: { score: Infinity } },
    { ...fixture.events[0].event, target: { type: 'runtime', id: 'a' } },
  ])
    assert.equal(EventSchema.safeParse(invalid).success, false);
  assert.deepEqual(BatchReceiptSchema.parse({ batch_id: 'b1', status: 'accepted' }), {
    batch_id: 'b1',
    status: 'accepted',
  });
  assert.equal(BatchReceiptSchema.safeParse({ batch_id: 'b1', status: 'executed' }).success, false);
});

test('input rejects ambiguous event identities, duplicate candidates and unknown explicit targets', () => {
  const cases = [sample(), sample(), sample(), sample()];
  cases[0].events.push(cases[0].events[0]);
  cases[1].routing_rules.push(cases[1].routing_rules[0]);
  cases[2].events[0].event.target.id = 'missing';
  cases[3].routing_rules = [];
  for (const value of cases) assert.equal(DecisionInputSchema.safeParse(value).success, false);
});
