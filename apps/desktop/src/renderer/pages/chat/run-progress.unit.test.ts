import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatSnapshot, RuntimeEvent } from '@hi-harness/contracts';
import { currentRunPhase, currentRunProgress, runToolLabel } from './run-progress.js';
import { runToolNotice } from '../diagnostics/tool-diagnostics.js';

type Payload<T> = T extends RuntimeEvent ? Omit<T, 'sequence' | 'nativeRunId'> : never;

test('run details keep updating between replies and ignore events from other runs', () => {
  const events: ChatSnapshot['events'] = [];
  function push(payload: Payload<RuntimeEvent>, runId = 'current') {
    events.push({ runId, event: { ...payload, nativeRunId: runId, sequence: events.length + 1 } });
    return currentRunProgress(events, 'current');
  }
  assert.equal(push({ type: 'retrying', active: true }).retrying, true);
  assert.equal(push({ type: 'retrying', active: false }, 'other').retrying, true);
  assert.equal(push({ type: 'retrying', active: false }).retrying, false);
  push({ type: 'tool_completed', name: 'request_output', callId: 'intro', failed: false });
  assert.deepEqual(push({ type: 'terminal', state: 'succeeded' }, 'other'), {
    sequence: 4,
    ended: false,
    retrying: false,
  });
  assert.equal(push({ type: 'tool_started', name: 'read', callId: 'file' }).sequence, 6);
  assert.equal(push({ type: 'terminal', state: 'succeeded' }).ended, true);
});

test('execution details and inline failures use localized tool labels', () => {
  assert.equal(runToolLabel('skill', '{"name":"guide"}'), '读取技能 guide');
  assert.equal(runToolLabel('webSearch'), '检索网页');
  const runId = 'current';
  const base = { callId: 'a', nativeRunId: runId, sequence: 1, name: 'mcp__browser__open' };
  const failed = { ...base, type: 'tool_completed', failed: true } as const;
  function notice(name: string) {
    const events = [{ runId, event: { ...failed, name } }];
    return runToolNotice({ runId, events, status: 'failed' }, runToolLabel);
  }
  assert.equal(notice(base.name), '执行操作：调用失败');
  assert.equal(notice('CommandExecution'), '执行命令：调用失败');
});

test('phase progress distinguishes planning, real work, retries, and intermediate commentary', () => {
  const events: ChatSnapshot['events'] = [];
  function push(payload: Payload<RuntimeEvent>, runId = 'current') {
    events.push({ runId, event: { ...payload, nativeRunId: runId, sequence: events.length + 1 } });
    return currentRunPhase(events, 'current');
  }
  const initial = { phase: 'understanding', retrying: false };
  assert.deepEqual(currentRunPhase(undefined, 'current'), initial);
  assert.deepEqual(push({ type: 'started' }), initial);
  assert.deepEqual(
    push({
      type: 'text',
      text: 'I will inspect the application first.',
      mode: 'append',
      itemId: 'a',
    }),
    initial,
  );
  assert.deepEqual(push({ type: 'tool_started', name: 'pwsh', callId: 'a' }), {
    phase: 'working',
    retrying: false,
  });
  assert.deepEqual(push({ type: 'retrying', active: true }), {
    phase: 'working',
    retrying: true,
  });
  assert.deepEqual(push({ type: 'retrying', active: false }), {
    phase: 'working',
    retrying: false,
  });
  assert.deepEqual(push({ type: 'tool_completed', name: 'pwsh', callId: 'a', failed: false }), {
    phase: 'working',
    retrying: false,
  });
  assert.deepEqual(
    push({ type: 'text', text: 'Checking the next item.', mode: 'append', itemId: 'b' }),
    {
      phase: 'replying',
      retrying: false,
    },
  );
  // More work after an interim message moves the phase back to active work.
  assert.deepEqual(push({ type: 'tool_started', name: 'mcp__hh__pwsh', callId: 'b' }), {
    phase: 'working',
    retrying: false,
  });
  push({ type: 'tool_completed', name: 'mcp__hh__pwsh', callId: 'b', failed: true });
  assert.equal(
    push({ type: 'tool_started', name: 'mcp__hh__read_image', callId: 'c' }).phase,
    'working',
  );
  assert.deepEqual(
    push({ type: 'tool_completed', name: 'read_image', callId: 'c', failed: false }),
    {
      phase: 'working',
      retrying: false,
    },
  );
  assert.deepEqual(push({ type: 'tool_started', name: 'request_output', callId: 'reply' }), {
    phase: 'replying',
    retrying: false,
  });
  assert.deepEqual(
    push({ type: 'tool_completed', name: 'request_output', callId: 'reply', failed: false }),
    {
      phase: 'replying',
      retrying: false,
    },
  );
  // Events from another run never move this run's phase.
  assert.equal(
    push({ type: 'tool_started', name: 'exec', callId: 'other' }, 'another').phase,
    'replying',
  );
});

test('a bounded snapshot beginning with a completion still reports work in progress', () => {
  assert.deepEqual(
    currentRunPhase(
      [
        {
          runId: 'current',
          event: {
            type: 'tool_completed',
            name: 'exec_command',
            callId: 'a',
            failed: false,
            sequence: 102,
            nativeRunId: 'native',
          },
        },
      ],
      'current',
    ),
    { phase: 'working', retrying: false },
  );
});

test('cumulative tool metadata keeps the phase stable after earlier events roll out', () => {
  // Only a trailing text delta remains from this long run's bounded event window.
  const textOnly: ChatSnapshot['events'] = [
    {
      runId: 'current',
      event: {
        type: 'text',
        text: 'The final summary is ready.',
        mode: 'append',
        itemId: 'reply',
        sequence: 401,
        nativeRunId: 'native',
      },
    },
  ];
  assert.deepEqual(currentRunPhase(textOnly, 'current', 12), {
    phase: 'replying',
    retrying: false,
  });
  assert.deepEqual(currentRunPhase([], 'current', 12), { phase: 'working', retrying: false });
});
