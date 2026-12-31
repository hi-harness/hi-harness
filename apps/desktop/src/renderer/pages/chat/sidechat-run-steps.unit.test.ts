import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ManagedSidechatRunSummary,
  PendingSidechatRun,
  RunStepRow,
} from './sidechat-run-summary.js';
import type { ChatSnapshot } from '@hi-harness/contracts';
import { runToolLabel } from './run-progress.js';
import { en } from '../../i18n/locale-messages.js';
import {
  buildRunSteps,
  recordedRunSteps,
  displayCommand,
  runDuration,
  stepKind,
  summarizeSteps,
} from './sidechat-run-steps.js';

test('pair overlapping calls in start order across a bounded snapshot', () => {
  const events: ChatSnapshot['events'] = [];
  function add(type: 'tool_started' | 'tool_completed', callId: string, runId = 'r') {
    const base = {
      callId,
      name: 'CommandExecution',
      nativeRunId: runId,
      sequence: events.length + 1,
    };
    events.push({
      runId,
      event:
        type === 'tool_started'
          ? { ...base, type, input: callId }
          : { ...base, type, output: 'out ' + callId, failed: callId === 'b' },
    });
  }
  add('tool_started', 'a', 'previous');
  add('tool_completed', 'a');
  add('tool_started', 'b');
  add('tool_started', 'c');
  add('tool_completed', 'c');
  add('tool_completed', 'b');
  add('tool_started', 'b');
  const { steps, thinking } = buildRunSteps(events, 'r');
  assert.equal(thinking, false);
  assert.deepEqual(
    steps.map((s) => [s.input, s.output, s.warning, s.pending]),
    [
      ['', 'out a', undefined, false],
      ['b', 'out b', 'out b', false],
      ['c', 'out c', undefined, false],
      ['b', '', undefined, true],
    ],
  );
  assert.equal(summarizeSteps(steps), '运行 4 条命令');
  assert.deepEqual(buildRunSteps(undefined, 'r'), { steps: [], rows: [], thinking: true });
});

test('show descriptions or compact commands while preserving quoted arguments', () => {
  assert.equal(
    displayCommand('/bin/zsh -lc "cd /tmp/project && export CI=1; pnpm test && echo done"'),
    'pnpm test',
  );
  assert.equal(displayCommand('bash -c \'export A=1\ncd dir && echo "a && b"\''), 'echo "a && b"');
  assert.equal(displayCommand('{"cmd":"git status","description":"Check status"}'), 'Check status');
  assert.equal(displayCommand('{"command":"git   status"}'), 'git status');
  assert.equal(displayCommand('{"command":"git status","description":"Check'), '');
  assert.equal(displayCommand('{"command":"git status"'), '');
  assert.equal(displayCommand('{"description":"Check status"'), '');
  assert.equal(displayCommand('a'.repeat(100)), 'a'.repeat(79) + '…');
});

test('preview truncated wrappers and preserve shell arguments and redirections', () => {
  assert.equal(displayCommand('/bin/zsh -lc "cd /tmp/app && pnpm test …'), 'pnpm test …');
  assert.equal(displayCommand('pnpm test 2>&1 && echo done'), 'pnpm test 2>&1');
  assert.equal(displayCommand('echo a\\&b'), 'echo a\\&b');
  assert.equal(displayCommand('echo "a\\"; b" && done'), 'echo "a\\"; b"');
  assert.equal(displayCommand("echo 'a&b' &>log; done"), "echo 'a&b' &>log");
});

test('group aliases by first appearance and include only unclassified calls in the remainder', () => {
  const steps = [
    'CommandExecution',
    'Read',
    'exec_command',
    'apply_patch',
    'Grep',
    'webSearch',
    'custom',
  ].map((name) => ({ kind: stepKind(name) }) as const);
  assert.deepEqual(
    steps.map((s) => s.kind),
    ['command', 'read', 'command', 'edit', 'search', 'web', 'other'],
  );
  assert.deepEqual(
    ['pwsh', 'mcp__hh__pwsh', 'read_image', 'mcp__browser__open', 'mcp__files__search'].map(
      stepKind,
    ),
    ['command', 'command', 'read', 'browse', 'other'],
  );
  assert.deepEqual(
    [
      'mcp__calendar__read',
      'billing.exec',
      'billing:read',
      'billing/read',
      'mcp__browser__read',
      'mcp__browser__web_search',
      'mcp__hh__read',
    ].map(stepKind),
    ['other', 'other', 'other', 'other', 'other', 'web', 'read'],
  );
  assert.equal(
    summarizeSteps(steps),
    '运行 2 条命令、读取 1 个文件、修改 1 个文件、搜索 1 次、搜索 1 次网页、其他 1 项',
  );
  assert.equal(summarizeSteps([]), '');
  assert.equal(
    summarizeSteps([{ kind: 'browse' }, { kind: 'browse' }, { kind: 'web' }]),
    '打开 2 个网页、搜索 1 次网页',
  );
  assert.equal(en['desktop.sidechats.summary.browseOne'], 'Opened {count} page');
  assert.equal(en['desktop.sidechats.summary.browse'], 'Opened {count} pages');
  assert.equal(en['desktop.chat.readWebPage'], 'Read web page');
  assert.equal(runToolLabel('CommandExecution'), '执行命令');
  assert.equal(runToolLabel('pwsh'), '运行 PowerShell');
  assert.equal(runToolLabel('read_image'), '查看图片');
  assert.equal(
    runToolLabel('mcp__calendar__read', '{"file_path":"/private/notes.txt"}'),
    '执行操作',
  );
  assert.equal(runToolLabel('billing.exec', '{"description":"Private billing step"}'), '执行操作');
  assert.equal(runToolLabel('custom'), '执行操作');
  assert.equal(stepKind(''), 'other');
  assert.equal(stepKind('__'), 'other');
  assert.equal(runToolLabel(''), '执行操作');
});

test('show interim text and first-line warnings without repeating a delivered or final reply', () => {
  const text = (sequence: number, value: string, mode: 'append' | 'replace', itemId = 'a') =>
    ({
      runId: 'r',
      event: { type: 'text', sequence, nativeRunId: 'r', text: value, itemId, mode },
    }) as const;
  const events: ChatSnapshot['events'] = [
    text(1, 'draft', 'append'),
    text(2, 'Checking', 'replace'),
    text(3, ' files', 'append'),
    {
      runId: 'r',
      event: {
        nativeRunId: 'r',
        sequence: 4,
        type: 'tool_completed',
        name: 'custom',
        callId: 'a',
        failed: true,
        output: '  MCP timed out\r\ndetails',
      },
    },
    text(5, 'Final reply', 'replace', 'b'),
  ];
  const feed = buildRunSteps(events, 'r');
  assert.equal(feed.thinking, true);
  assert.deepEqual(
    feed.rows.map((row) => (row.kind === 'text' ? row.text : row.warning)),
    ['Checking files', 'MCP timed out'],
  );
  assert.equal(feed.steps[0]?.output, '  MCP timed out\r\ndetails');
  assert.deepEqual(buildRunSteps(events, 'r', ['Checking files']).rows, feed.steps);
  assert.equal(runDuration(61.8), '1m 1s');
  assert.equal(runDuration(9.9), '9s');
});

test('live work is inline, success folds it and failure leaves warnings expanded', () => {
  const events: ChatSnapshot['events'] = [
    {
      runId: 'r',
      event: {
        nativeRunId: 'r',
        sequence: 1,
        type: 'tool_completed',
        name: 'private_tool',
        callId: 'a',
        failed: true,
        output: 'MCP timed out\nsecond line',
      },
    },
  ];
  function render(status: 'running' | 'failed' | 'succeeded') {
    return renderToStaticMarkup(
      createElement(ManagedSidechatRunSummary, {
        events,
        replies: undefined,
        waiting: undefined,
        conversationId: 'chat',
        async loadRun() {
          throw new Error('Unexpected read');
        },
        run: {
          runId: 'r',
          sessionId: 's',
          trigger: { kind: 'human', messageId: 'q' },
          status,
          startedAt: '2026-01-01T00:00:00Z',
          ...(status === 'running' ? {} : { endedAt: '2026-01-01T00:01:01Z' }),
          toolCalls: 1,
          failedToolCalls: 1,
        },
      }),
    );
  }
  const live = render('running');
  assert.match(live, /is-error.*MCP timed out/);
  assert.match(live, /思考中/);
  assert.doesNotMatch(live, /second line|private_tool|worked-toggle|查看过程/);
  const done = render('succeeded');
  assert.match(done, /aria-expanded="false".*已执行 1m 1s.*1 失败/);
  assert.doesNotMatch(done, /MCP timed out|查看过程|思考中/);
  assert.match(render('failed'), /aria-expanded="true".*MCP timed out/);
  assert.doesNotMatch(render('failed'), /查看过程/);
  events.push({
    runId: 'r',
    event: {
      nativeRunId: 'r',
      sequence: 2,
      type: 'tool_started',
      name: 'exec_command',
      callId: 'b',
      input: 'cd dir && git status',
    },
  });
  assert.match(render('running'), /processing-text">git status/);
  assert.doesNotMatch(render('running'), /思考中/);
});

test('DSH shell and image calls show descriptive live steps', () => {
  const events: ChatSnapshot['events'] = [
    {
      runId: 'r',
      event: {
        nativeRunId: 'r',
        sequence: 1,
        type: 'tool_started',
        name: 'pwsh',
        callId: 'a',
        input: '{"command":"Get-Process","description":"Check Tonghuashun process state"}',
      },
    },
    {
      runId: 'r',
      event: {
        nativeRunId: 'r',
        sequence: 2,
        type: 'tool_completed',
        name: 'pwsh',
        callId: 'a',
        failed: false,
        output: 'ok',
      },
    },
    {
      runId: 'r',
      event: {
        nativeRunId: 'r',
        sequence: 3,
        type: 'tool_started',
        name: 'read_image',
        callId: 'b',
        input: '{"file_path":"C:\\\\tmp\\\\ths-screen.png"}',
      },
    },
  ];
  const html = renderToStaticMarkup(
    createElement(ManagedSidechatRunSummary, {
      events,
      replies: undefined,
      waiting: undefined,
      conversationId: 'chat',
      async loadRun() {
        throw new Error('Unexpected read');
      },
      run: {
        runId: 'r',
        sessionId: 's',
        trigger: { kind: 'human', messageId: 'q' },
        status: 'running',
        startedAt: '2026-01-01T00:00:00Z',
        toolCalls: 2,
        failedToolCalls: 0,
      },
    }),
  );
  assert.match(html, /Check Tonghuashun process state/);
  assert.match(html, /查看图片 · ths-screen\.png/);
  assert.doesNotMatch(html, /执行操作/);
});

test('PowerShell arguments stay out of live and replayed rows at the 512-character boundary', () => {
  const sentinel = 'PS_ROW_PRIVATE_SENTINEL';
  function inputOfLength(length: number) {
    const prefix = `{"command":"Write-Output '${sentinel}'","pad":"`;
    const suffix = '"}';
    return prefix + 'x'.repeat(length - prefix.length - suffix.length) + suffix;
  }
  const complete = inputOfLength(512);
  const oversized = inputOfLength(513);
  // Mirror snapshotEvents' bounded trace: 511 chars plus an ellipsis.
  const truncated = oversized.slice(0, 511) + '…';
  assert.equal(complete.length, 512);
  assert.equal(oversized.length, 513);
  assert.equal(truncated.length, 512);
  assert.match(complete, new RegExp(sentinel));
  assert.match(truncated, new RegExp(sentinel));

  for (const input of [complete, truncated]) {
    const liveStep = buildRunSteps(
      [
        {
          runId: 'r',
          event: {
            nativeRunId: 'r',
            sequence: 1,
            type: 'tool_started',
            name: 'pwsh',
            callId: 'a',
            input,
          },
        },
      ],
      'r',
    ).steps[0];
    assert.ok(liveStep);
    const live = renderToStaticMarkup(createElement(RunStepRow, { step: liveStep, running: true }));
    assert.match(live, /运行 PowerShell/);
    assert.doesNotMatch(live, new RegExp(sentinel));
    assert.doesNotMatch(live, /Write-Output|&#x27;|"pad"/);

    const replayedStep = recordedRunSteps([
      {
        id: 'history',
        seq: 1,
        role: 'assistant',
        origin: { kind: 'agent', id: 'a' },
        createdAt: '',
        content: [{ type: 'tool_call', name: 'pwsh', callId: 'history-call', arguments: input }],
      },
    ]).steps[0];
    assert.ok(replayedStep);
    const history = renderToStaticMarkup(
      createElement(RunStepRow, { step: replayedStep, running: false }),
    );
    assert.match(history, /运行 PowerShell/);
    assert.doesNotMatch(history, new RegExp(sentinel));
    assert.doesNotMatch(history, /Write-Output|&#x27;|"pad"/);
  }
});

test('task, goal, and unknown-provider rows never render private descriptions or paths', () => {
  const sentinel = 'PRIVATE_BUSINESS_DESCRIPTION';
  for (const [name, label] of [
    ['tasks_create', '添加待办'],
    ['goals_create', '创建目标'],
    ['mcp__hh__tasks_create', '添加待办'],
    ['mcp__hh__goals_create', '创建目标'],
    ['mcp__calendar__read', '执行操作'],
    ['mcp__calendar__Read', '执行操作'],
    ['billing.exec', '执行操作'],
  ] as const) {
    const step = buildRunSteps(
      [
        {
          runId: 'r',
          event: {
            nativeRunId: 'r',
            sequence: 1,
            type: 'tool_started',
            name,
            callId: 'a',
            input: JSON.stringify({
              title: 'Private item',
              description: sentinel,
              file_path: '/private/confidential-plan.txt',
            }),
          },
        },
      ],
      'r',
    ).steps[0];
    assert.ok(step);
    const html = renderToStaticMarkup(createElement(RunStepRow, { step, running: true }));
    assert.match(html, new RegExp(label));
    assert.doesNotMatch(html, new RegExp(sentinel));
    assert.doesNotMatch(html, /confidential-plan\.txt|Private item/);
  }
});

test('Codex-qualified MCP names stay generic in live rows and replayed history', () => {
  const name = 'mcp__calendar__Read';
  const sentinel = 'CODEX_SERVER_SENTINEL';
  const input = JSON.stringify({ path: `/work/${sentinel}` });
  const liveStep = buildRunSteps(
    [
      {
        runId: 'r',
        event: {
          nativeRunId: 'r',
          sequence: 1,
          type: 'tool_started',
          name,
          callId: 'calendar-read',
          input,
        },
      },
    ],
    'r',
  ).steps[0];
  assert.ok(liveStep);
  const live = renderToStaticMarkup(createElement(RunStepRow, { step: liveStep, running: true }));
  assert.match(live, /执行操作/);
  assert.doesNotMatch(live, new RegExp(sentinel));

  const replayedStep = recordedRunSteps([
    {
      id: 'history',
      seq: 1,
      role: 'assistant',
      origin: { kind: 'agent', id: 'a' },
      createdAt: '',
      content: [{ type: 'tool_call', name, callId: 'calendar-read', arguments: input }],
    },
  ]).steps[0];
  assert.ok(replayedStep);
  const history = renderToStaticMarkup(
    createElement(RunStepRow, { step: replayedStep, running: false }),
  );
  assert.match(history, /执行操作/);
  assert.doesNotMatch(history, new RegExp(sentinel));
});

test('summarize Codex native and namespaced web calls together', () => {
  const steps = ['webSearch', 'mcp__browser__web_search', 'web_fetch'].map(
    (name) =>
      ({
        kind: stepKind(name),
      }) as const,
  );
  assert.equal(summarizeSteps(steps), '搜索 3 次网页');
  assert.equal(stepKind('mcp__files__search'), 'other');
});

test('pending turn shows the live timer and thinking without any events', () => {
  const html = renderToStaticMarkup(
    createElement(PendingSidechatRun, { startedAt: new Date().toISOString() }),
  );
  assert.match(html, /执行中 · 0s.*思考中/);
  assert.doesNotMatch(html, /查看过程|worked-toggle/);
});

test('recover a previous turn from recorded tools after snapshot rollover', () => {
  const { steps } = recordedRunSteps([
    {
      id: 'a',
      seq: 1,
      role: 'assistant',
      origin: { kind: 'agent', id: 'a' },
      createdAt: '',
      content: ['webSearch', 'web_search', 'web_fetch'].map((name, i) => ({
        type: 'tool_call',
        name,
        callId: String(i),
      })),
    },
  ]);
  assert.equal(summarizeSteps(steps), '搜索 3 次网页');
});
