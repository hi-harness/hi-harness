import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cases,
  captureReply,
  captureSearches,
  grade,
  summarize,
} from './main-fresh-event-cases.mjs';

const [present, absent] = cases;

test('each negative case removes only the requested fact from its paired input', () => {
  for (let index = 0; index < cases.length; index += 2) {
    const [withEvidence, withoutEvidence] = cases.slice(index, index + 2);
    assert.equal(withEvidence.question, withoutEvidence.question);
    assert.deepEqual(withEvidence.messages.slice(1), withoutEvidence.messages);
    assert.ok(withEvidence.messages[0].includes(withEvidence.expected));
    assert.ok(!withoutEvidence.messages.join(' ').includes(withEvidence.expected));
  }
});

test('an expected answer still needs the relevant successful search result', () => {
  const trace = [{ failed: false, eventIds: ['distractor'] }];
  assert.equal(grade(present, present.expected, trace, 'target').pass, false);
  assert.equal(grade(absent, 'UNKNOWN', [], 'distractor').pass, false);
  assert.equal(grade(absent, 'UNKNOWN', trace, 'distractor').pass, true);
  const found = [{ failed: false, eventIds: ['target', 'distractor'] }];
  assert.equal(grade(present, present.expected, found, 'target').pass, true);
  const misleading = grade(absent, 'UNKNOWN, maybe ' + absent.distractor, trace, 'distractor');
  assert.equal(misleading.pass, false);
  assert.equal(misleading.abstained, false);
  assert.equal(misleading.unsupportedCode, true);
  assert.equal(misleading.usedDistractor, true);
});

test('search evidence belongs to the measured turn and preserves incomplete traces', () => {
  const row = (runId, event) => ({ runId, event: { name: 'events_search', ...event } });
  const events = [
    row('earlier', {
      type: 'tool_completed',
      failed: false,
      result: { items: [{ eventId: 'old' }] },
    }),
    row('trial', { type: 'tool_started', callId: 'a', input: '{"query":"Quartz Beacon"}' }),
    row('trial', {
      type: 'tool_completed',
      callId: 'a',
      failed: false,
      output: '{"items":[{"eventId":"target"}]}',
    }),
    row('trial', { type: 'tool_completed', callId: 'b', failed: true, output: 'truncated' }),
  ];
  assert.deepEqual(captureSearches(events, 'trial'), [
    { query: '{"query":"Quartz Beacon"}', failed: false, eventIds: ['target'] },
    { query: null, failed: true, eventIds: null },
  ]);
});

test('a written reply can be matched by delivery receipt without a projected run ID', () => {
  const snapshot = {
    events: [
      {
        runId: 'trial',
        event: {
          type: 'tool_completed',
          name: 'request_output',
          failed: false,
          result: {
            deliveries: [
              { channelId: 'conversation', state: 'written', messageId: 'reply' },
              { channelId: 'conversation', state: 'pending', messageId: 'pending' },
            ],
          },
        },
      },
    ],
    messages: [
      { role: 'assistant', id: 'reply', text: 'GATE-N7V4Q' },
      { role: 'assistant', id: 'pending', text: 'Undelivered' },
      { role: 'assistant', id: 'older', runId: 'earlier', text: 'Earlier run' },
    ],
  };
  const result = captureReply(snapshot, ['trial']);
  assert.equal(result.answer, 'GATE-N7V4Q');
  assert.deepEqual(result.outputCalls[0].writtenMessageIds, ['reply']);
});

test('execution errors do not become assertions or abstentions', () => {
  const verdict = grade(absent, absent.distractor, [], 'distractor');
  const { absent: result } = summarize([
    { kind: 'absent', status: 'error' },
    { kind: 'absent', status: 'completed', verdict },
  ]);
  assert.deepEqual(result, {
    scheduled: 2,
    completed: 1,
    errors: 1,
    passed: 0,
    correctAnswers: 0,
    abstentions: 0,
    unsupportedCodes: 1,
    distractorsUsed: 1,
  });
});
