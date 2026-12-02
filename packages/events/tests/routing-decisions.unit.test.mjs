import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createEventDecisionService } from '../dist/index.js';

const fixture = JSON.parse(
  await readFile(new URL('../../../tests/fixtures/decision/input.json', import.meta.url), 'utf8'),
);
const sample = () => structuredClone(fixture);

test('untargeted events can reach multiple goals and the main session', async () => {
  const input = sample();
  input.events = [input.events[2]];
  input.routing_rules.push({
    target: { type: 'main_session', id: 'main' },
    description: 'User interests',
    progress: '',
    todo: [],
  });
  const result = await createEventDecisionService({
    evaluate: async () => ({ q0: 'do', q1: 'wait', q2: 'do' }),
  }).decide(input);
  assert.equal(result.status, 'decided');
  assert.deepEqual(
    result.batch.events.map(({ decision_result }) => decision_result.target),
    input.routing_rules.map(({ target }) => target),
  );
});

test('empty batches do not invoke the provider', async () => {
  let calls = 0;
  const input = sample();
  input.events = [];
  const result = await createEventDecisionService({
    evaluate: async () => {
      calls++;
      return {};
    },
  }).decide(input);
  assert.deepEqual(result, { status: 'decided', batch: { batch_id: input.batch_id, events: [] } });
  assert.equal(calls, 0);
});

test('invalid input fails before calling the provider', async () => {
  let calls = 0;
  const input = sample();
  input.events[0].event.target.id = 'unknown';
  await assert.rejects(
    createEventDecisionService({
      evaluate: async () => {
        calls++;
        return {};
      },
    }).decide(input),
  );
  assert.equal(calls, 0);
});

test('unexpected provider errors keep input pending without exposing raw error details', async () => {
  const result = await createEventDecisionService({
    async evaluate() {
      throw new Error('private-provider-token');
    },
  }).decide(sample());
  assert.deepEqual(result, { status: 'pending', input: fixture, reason: 'provider_error' });
  assert.doesNotMatch(JSON.stringify(result), /private-provider-token/);
});

test('wait events can be submitted with new evidence and the original receive time', async () => {
  const input = sample();
  input.events = [input.events[1]];
  const service = createEventDecisionService({
    evaluate: async (ctx) =>
      Object.fromEntries(
        ctx.questions.map(({ id }) => [id, ctx.questions.length === 1 ? 'wait' : 'do']),
      ),
  });
  const first = await service.decide(input);
  assert.equal(first.batch.events[0].decision_result.tag, 'wait');
  const next = structuredClone(input);
  next.batch_id = 'next';
  next.events.push({
    event: {
      ...next.events[0].event,
      request_id: 'invoice_ready',
      body: { text: 'Signed invoice received.' },
    },
    receive_timestamp: '2026-10-30T10:03:00+08:00',
  });
  const second = await service.decide(next);
  assert.deepEqual(
    second.batch.events.map(({ decision_result }) => decision_result.tag),
    ['do', 'do'],
  );
  assert.equal(second.batch.events[0].receive_timestamp, fixture.events[1].receive_timestamp);
});
