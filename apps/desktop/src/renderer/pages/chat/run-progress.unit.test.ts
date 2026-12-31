import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatSnapshot, RuntimeEvent } from '@hi-harness/contracts';
import { currentRunProgress, runToolLabel, runToolPreview } from './run-progress.js';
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

test('execution details expose only allowlisted progress metadata', () => {
  assert.equal(runToolLabel('skill', '{"name":"guide"}'), '读取技能 guide');
  assert.equal(runToolLabel('mcp__hh__skill', '{"name":"guide"}'), '读取技能 guide');
  assert.equal(runToolLabel('webSearch'), '检索网页');
  const powershell = '{"command":"Get-Process","description":"Check Tonghuashun process state"}';
  assert.equal(
    runToolLabel('pwsh', powershell),
    '运行 PowerShell · Check Tonghuashun process state',
  );
  assert.equal(
    runToolLabel('mcp__hh__pwsh', powershell),
    '运行 PowerShell · Check Tonghuashun process state',
  );
  assert.equal(
    runToolLabel('read_image', '{"file_path":"C:\\\\tmp\\\\ths-screen.png"}'),
    '查看图片 · ths-screen.png',
  );
  assert.equal(
    runToolLabel('mcp__hh__read', '{"file_path":"/home/private/notes.txt"}'),
    '读取文件 · notes.txt',
  );
  assert.equal(
    runToolLabel(
      'mcp__browser__open',
      '{"url":"https://example.com","description":"PRIVATE_BROWSER_DESCRIPTION"}',
    ),
    '打开网页',
  );
  assert.equal(runToolPreview('mcp__browser__open', '{"url":"https://example.com"}'), '');
  assert.equal(
    runToolLabel('mcp__browser__web_fetch', '{"url":"https://example.com"}'),
    '读取网页',
  );
  assert.equal(runToolLabel('mcp__browser__fetchurl', '{"url":"https://example.com"}'), '读取网页');
  assert.equal(runToolPreview('pwsh', powershell), 'Check Tonghuashun process state');
  const powershellWithSecret = JSON.stringify({
    command: "Write-Output 'PS_PRIVATE_SENTINEL'",
    description: 'Check account status',
  });
  assert.equal(
    runToolLabel('pwsh', powershellWithSecret),
    '运行 PowerShell · Check account status',
  );
  assert.equal(runToolPreview('pwsh', powershellWithSecret), 'Check account status');
  assert.equal(
    runToolPreview('pwsh', JSON.stringify({ command: "Write-Output 'PS_PRIVATE_SENTINEL'" })),
    '',
  );
  assert.equal(
    runToolPreview(
      'mcp__hh__pwsh',
      '{"command":"Write-Output \\"PS_PRIVATE_SENTINEL","description":',
    ),
    '',
  );

  const privateSentinel = 'PRIVATE_BUSINESS_DESCRIPTION';
  const privateInput = JSON.stringify({ title: 'Private task', description: privateSentinel });
  for (const [name, label] of [
    ['tasks_create', '添加待办'],
    ['goals_create', '创建目标'],
    ['mcp__hh__tasks_create', '添加待办'],
    ['mcp__hh__goals_create', '创建目标'],
  ] as const) {
    assert.equal(runToolLabel(name, privateInput), label);
    const events = [
      {
        runId: 'current',
        event: {
          type: 'tool_started' as const,
          name,
          callId: 'a',
          input: privateInput,
          nativeRunId: 'current',
          sequence: 1,
        },
      },
      {
        runId: 'current',
        event: {
          type: 'tool_completed' as const,
          name,
          callId: 'a',
          failed: true,
          output: 'failed',
          nativeRunId: 'current',
          sequence: 2,
        },
      },
    ];
    const notice = runToolNotice({ runId: 'current', events, status: 'failed' }, runToolLabel);
    assert.equal(notice, label + '：调用失败');
    assert.doesNotMatch(notice ?? '', new RegExp(privateSentinel));
  }

  // Unknown namespaces and dotted provider names neither get built-in labels nor field extraction.
  for (const name of ['mcp__calendar__read', 'billing.exec', 'mcp__browser__read']) {
    assert.equal(
      runToolLabel(
        name,
        '{"file_path":"/private/secret.txt","description":"PRIVATE_PROVIDER_TEXT"}',
      ),
      '执行操作',
    );
    assert.equal(runToolPreview(name, '{"command":"PRIVATE_PROVIDER_TEXT"}'), '');
  }
  assert.equal(runToolLabel('custom', '{"description":"PRIVATE_CUSTOM_TEXT"}'), '执行操作');
  assert.equal(runToolPreview('custom', '{"description":"PRIVATE_CUSTOM_TEXT"}'), '');
  assert.equal(runToolLabel('custom'), '执行操作');
});

test('failure notices use localized labels without leaking private tool inputs', () => {
  const runId = 'current';
  const base = { callId: 'a', nativeRunId: runId, sequence: 1, name: 'mcp__browser__open' };
  const failed = { ...base, type: 'tool_completed', failed: true } as const;
  function notice(name: string) {
    const events = [{ runId, event: { ...failed, name } }];
    return runToolNotice({ runId, events, status: 'failed' }, runToolLabel);
  }
  assert.equal(notice(base.name), '打开网页：调用失败');
  assert.equal(notice('CommandExecution'), '执行命令：调用失败');
  assert.equal(notice('mcp__browser__web_fetch'), '读取网页：调用失败');
  const secret = 'PS_NOTICE_PRIVATE_SENTINEL';
  const events = [
    {
      runId,
      event: {
        type: 'tool_started' as const,
        name: 'pwsh',
        callId: 'a',
        input: JSON.stringify({ command: `Write-Output '${secret}'` }),
        nativeRunId: runId,
        sequence: 1,
      },
    },
    {
      runId,
      event: { ...failed, name: 'pwsh', sequence: 2 },
    },
  ];
  const failureNotice = runToolNotice({ runId, events, status: 'failed' }, runToolLabel);
  assert.equal(failureNotice, '运行 PowerShell：调用失败');
  assert.doesNotMatch(failureNotice ?? '', new RegExp(secret));

  const codexName = 'mcp__calendar__Read';
  const codexSecret = 'CODEX_CALENDAR_PRIVATE_MARKER';
  const codexEvents = [
    {
      runId,
      event: {
        type: 'tool_started' as const,
        name: codexName,
        callId: 'calendar-read',
        input: JSON.stringify({ path: `/work/${codexSecret}` }),
        nativeRunId: runId,
        sequence: 1,
      },
    },
    {
      runId,
      event: {
        type: 'tool_completed' as const,
        name: codexName,
        callId: 'calendar-read',
        failed: true,
        output: 'denied',
        nativeRunId: runId,
        sequence: 2,
      },
    },
  ];
  const codexNotice = runToolNotice({ runId, events: codexEvents, status: 'failed' }, runToolLabel);
  assert.equal(codexNotice, '执行操作：调用失败');
  assert.doesNotMatch(codexNotice ?? '', new RegExp(codexSecret));
});
