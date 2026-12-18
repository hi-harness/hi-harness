import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshotEvents } from '../dist/snapshot-events.js';

const run = { runId: 'current', status: 'running' };

test('live tool previews preserve diagnostics without modifying the full run detail', () => {
  const large = 'x'.repeat(16384);
  const input = JSON.stringify({ large, name: 'guide' });
  const output = JSON.stringify({ large, details: { error: 'E_EXTENSION_BUSY' } });
  const result = { large };
  const events = [
    { type: 'tool_started', name: 'skill', input },
    { type: 'tool_completed', failed: true, output, result },
    { type: 'tool_started', name: 'search', input: large },
    { type: 'tool_completed', failed: false, output: large, result },
    { type: 'tool_completed', failed: true, output: large, errorCode: 'timeout' },
  ];
  const original = structuredClone(events);
  const projected = snapshotEvents({ run, events }).map(({ event }) => event);
  assert.deepEqual(JSON.parse(projected[0].input), { name: 'guide' });
  assert.equal(JSON.parse(projected[1].output).details.error, 'E_EXTENSION_BUSY');
  assert.ok(projected[2].input.length <= 512);
  assert.ok(projected[3].output.length <= 512);
  assert.ok(projected[4].output.length <= 512);
  assert.equal(projected[4].errorCode, 'timeout');
  assert.ok(projected.every((event) => !('result' in event)));
  assert.deepEqual(events, original);
});

test('only unresolved older prompts precede the current run tail, in event order', () => {
  const approval = { type: 'approval_required', approvalRef: 'same' };
  const question = { type: 'user_input_required', request: { id: 'same' } };
  const tail = [
    ...Array.from({ length: 98 }, (_, sequence) => ({ type: 'text', sequence })),
    { type: 'approval_resolved', approvalRef: 'done' },
    { type: 'user_input_resolved', requestId: 'answered' },
  ];
  const events = [
    approval,
    question,
    { ...approval, approvalRef: 'done' },
    { ...question, request: { id: 'answered' } },
    { type: 'started' },
    ...tail,
  ];
  assert.deepEqual(
    snapshotEvents({ run, events }),
    [approval, question, ...tail].map((event) => ({ runId: run.runId, event })),
  );
  assert.deepEqual(snapshotEvents(undefined), []);
});
