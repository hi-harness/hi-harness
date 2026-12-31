import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const execute = promisify(execFile);
const token = 'cli-test-account-token';

async function gatewayEnv(t, responses, { parallel = false } = {}) {
  const remaining = [...responses];
  const server = createServer(async (request, response) => {
    try {
      const index = parallel ? remaining.findIndex(([, path]) => path === request.url) : 0;
      assert.ok(index >= 0, 'Unexpected request: ' + request.url);
      const [[method, path, output, expectedBody, status = 200]] = remaining.splice(index, 1);
      assert.equal(request.method, method);
      assert.equal(request.url, path);
      assert.equal(request.headers.authorization, 'Bearer ' + token);
      assert.equal(request.headers['x-agent-id'], 'test-agent');
      if (expectedBody) {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        assert.deepEqual(JSON.parse(Buffer.concat(chunks)), expectedBody);
      }
      response.statusCode = status;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(await output));
    } catch (error) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 'unexpected_request' } }));
      t.diagnostic(String(error));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = {
    ...process.env,
    HH_URL: 'http://127.0.0.1:' + server.address().port,
    HH_API_TOKEN: token,
    HH_AGENT_ID: 'test-agent',
  };
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    assert.equal(remaining.length, 0);
  });
  return env;
}

async function serve(t, responses, options) {
  const env = await gatewayEnv(t, responses, options);
  return async (...args) => {
    const { stdout } = await execute(process.execPath, [cli, ...args], { env, timeout: 8000 });
    return JSON.parse(stdout);
  };
}

const sourcePath = '/v1/chat/conversations/source';
const userMessage = { id: 'message-id', role: 'user', clientMessageId: 'request-id' };
const generated = {
  memoryId: 'generated-record',
  origin: 'memory-compress',
  content: 'Checklist R17',
  evidence: [{ sourceId: 'message:message-id' }],
};

test('generation verifies the exact source message across wiki pages', async (t) => {
  const run = await serve(t, [
    [
      'POST',
      '/v1/chat/history-sessions/create',
      { conversationId: 'source' },
      { profileId: 'codex', clientConversationId: 'request-id' },
    ],
    [
      'POST',
      sourcePath + '/messages',
      { messages: [userMessage] },
      { text: 'My release checklist is R17.', clientMessageId: 'request-id' },
    ],
    [
      'GET',
      '/v1/chat/memory-documents?limit=100',
      {
        items: [{ ...generated, evidence: [{ sourceId: 'message:unrelated' }] }],
        nextCursor: '100',
      },
    ],
    ['GET', '/v1/chat/memory-documents?cursor=100&limit=100', { items: [generated] }],
  ]);
  assert.deepEqual(
    await run(
      'memory',
      'generate',
      '--profile',
      'codex',
      '--request-id',
      'request-id',
      '--text',
      'My release checklist is R17.',
    ),
    {
      status: 'generated',
      conversationId: 'source',
      requestId: 'request-id',
      messageId: 'message-id',
      entries: [generated],
    },
  );
});

test('recall preserves partial results and Chat reads only the run started by its message', async (t) => {
  const recall = {
    partial: true,
    rerank: { state: 'unavailable', reason: 'jev_not_available' },
    items: [{ content: 'Checklist R17' }],
  };
  const run = await serve(t, [
    ['POST', '/v1/memories/recall', recall, { query: 'checklist', mode: 'keyword', topK: 3 }],
    ['GET', '/v1/chat/conversations/main', { conversationId: 'source' }],
    [
      'POST',
      sourcePath + '/messages',
      {
        messages: [
          userMessage,
          {
            role: 'assistant',
            source: { kind: 'speak', conversationId: 'source', runId: 'wanted' },
            text: 'R17',
          },
          { role: 'assistant', runId: 'other', text: 'Unrelated reply' },
        ],
        runs: [
          {
            runId: 'wanted',
            status: 'succeeded',
            trigger: { kind: 'human', messageId: 'message-id' },
          },
          {
            runId: 'other',
            status: 'failed',
            trigger: { kind: 'human', messageId: 'another-user-message' },
          },
        ],
      },
      { text: 'Which checklist?', clientMessageId: 'request-id' },
    ],
    [
      'GET',
      sourcePath + '/runs/wanted',
      {
        runId: 'wanted',
        status: 'succeeded',
        messages: [
          {
            role: 'assistant',
            phase: 'final_answer',
            content: [{ type: 'text', text: 'Private closing note' }],
          },
        ],
      },
    ],
  ]);
  assert.deepEqual(
    await run('memory', 'recall', '--mode', 'keyword', '--query', 'checklist', '--top-k', '3'),
    recall,
  );
  assert.deepEqual(
    await run('chat', 'send', '--request-id', 'request-id', '--text', 'Which checklist?'),
    {
      status: 'succeeded',
      conversationId: 'source',
      requestId: 'request-id',
      messageId: 'message-id',
      runId: 'wanted',
      reply: 'R17',
    },
  );
});

test('status reports the main selection and the desktop Needs Me view without disclosing credentials', async (t) => {
  const run = await serve(
    t,
    [
      [
        'GET',
        '/v1/auth/session',
        {
          account: {
            accountId: 'owner',
            displayName: 'Test',
            kind: 'local',
            avatarDataUrl: 'private',
          },
          agent: { agentId: 'test-agent', name: 'Test Agent' },
        },
      ],
      ['GET', '/v1/status', { execution: 'external' }],
      [
        'GET',
        '/v1/chat/conversations/main',
        {
          conversationId: 'main',
          runtimeProfileId: 'pi',
          runtimeModel: { id: 'example', configurationId: 'cfg' },
        },
      ],
      ['GET', '/v1/notifications', { runningCount: 2, queuedCount: 1 }],
      [
        'GET',
        '/v1/tasks/counts',
        {
          items: [
            { worker: 'human', state: 'done', count: 3 },
            { worker: 'agent', state: 'open', count: 4 },
            { worker: 'agent', state: 'awaiting_confirmation', count: 2 },
            { worker: 'human', state: 'open', count: 1 },
            { worker: 'human', state: 'in_progress', count: 2 },
          ],
        },
      ],
    ],
    { parallel: true },
  );
  const info = await run('status');
  assert.equal(info.needsMe, 5);
  assert.equal(info.main.profileId, 'pi');
  assert.equal(info.main.model.configurationId, 'cfg');
  assert.equal(info.runningCount, 2);
  assert.equal(info.queuedCount, 1);
  assert.equal(info.agent.agentId, 'test-agent');
  assert.doesNotMatch(JSON.stringify(info), /cli-test-account-token|private/);
});

test('status distinguishes missing capabilities from zero work', async (t) => {
  const run = await serve(
    t,
    [
      ['GET', '/v1/auth/session', { account: {}, agent: {} }],
      ['GET', '/v1/status', { execution: 'unconfigured' }],
      ['GET', '/v1/chat/conversations/main', { conversationId: 'main' }],
      ['GET', '/v1/notifications', { runningCount: 0, queuedCount: 0 }],
      ['GET', '/v1/tasks/counts', { error: { code: 'not_implemented' } }, undefined, 501],
    ],
    { parallel: true },
  );
  const info = await run('status');
  assert.equal(info.main.profileId, null);
  assert.equal(info.needsMe, null);
  assert.equal(info.runningCount, 0);
  assert.deepEqual(info.unavailable, { tasks: 'not_implemented' });
});

test('pending reads only unresolved items on the selected Goal run without switching the Profile', async (t) => {
  const approval = { id: 'approval', kind: 'command', details: { command: 'pwd' } };
  const question = {
    runId: 'current',
    id: 'input',
    questions: [{ id: 'q1', question: 'Which build?' }],
  };
  const run = await serve(t, [
    ['GET', '/v1/goals/g/conversation', { conversationId: 'source' }],
    [
      'GET',
      sourcePath + '?limit=1',
      {
        conversationId: 'source',
        status: 'awaiting_approval',
        runId: 'current',
        events: [
          {
            runId: 'old',
            event: { type: 'approval_required', approvalRef: 'old', request: { id: 'old' } },
          },
          {
            runId: 'current',
            event: {
              type: 'approval_required',
              approvalRef: 'previous',
              request: { id: 'previous' },
            },
          },
          { runId: 'current', event: { type: 'approval_resolved', approvalRef: 'previous' } },
          {
            runId: 'current',
            event: { type: 'approval_required', approvalRef: 'active', request: approval },
          },
        ],
        userInputRequests: [{ runId: 'old', id: 'outdated' }, question],
      },
    ],
  ]);
  const result = await run('chat', 'pending', '--goal', 'g');
  assert.deepEqual(result.approvals, [approval]);
  assert.deepEqual(result.inputs, [question]);
  assert.equal(result.runId, 'current');
  await assert.rejects(run('chat', 'pending', '--respond'), /interactive terminal/);
  for (const flag of ['--conversation', '--profile'])
    await assert.rejects(
      run('chat', 'send', '--goal', 'g', flag, 'other', '--text', 'hello'),
      /Use only one/,
    );
});

test('send follows an accepted addition to an existing run without claiming a new turn', async (t) => {
  const steering = { runId: 'active', receipt: { status: 'accepted', nativeInputId: 'private' } };
  const active = { runId: 'active', trigger: { kind: 'session' }, status: 'succeeded' };
  const run = await serve(t, [
    [
      'POST',
      sourcePath + '/messages',
      {
        messages: [
          { role: 'assistant', runId: 'active', text: 'Earlier reply' },
          { ...userMessage, steering },
          { role: 'assistant', runId: 'active', source: { kind: 'goal' }, text: 'Internal report' },
        ],
        runs: [active, { ...active, runId: 'unrelated' }],
      },
    ],
    [
      'GET',
      sourcePath + '/runs/active',
      {
        ...active,
        messages: [
          {
            role: 'assistant',
            phase: 'final_answer',
            content: [{ type: 'text', text: 'Internal final' }],
          },
          {
            role: 'tool',
            content: [
              {
                type: 'tool_result',
                isError: true,
                name: 'goals_publish_progress',
                callId: 'call',
                content: 'private',
              },
            ],
          },
        ],
      },
    ],
  ]);
  const result = await run(
    'chat',
    'send',
    '--conversation',
    'source',
    '--request-id',
    'request-id',
    '--text',
    'Publish',
  );
  assert.equal(result.status, 'accepted');
  assert.equal(result.runStatus, 'succeeded');
  assert.equal(result.runId, 'active');
  assert.equal(result.steering.receipt.status, 'accepted');
  assert.equal(result.reply, '');
  assert.deepEqual(result.steps, [
    { callId: 'call', name: 'goals_publish_progress', status: 'failed' },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private|Internal|Earlier/);
});

test('send reports preparation failure only for its own message, even without a run', async (t) => {
  const failure = {
    messages: [userMessage],
    status: 'failed',
    failureReason: 'runtime_preparation_failed',
  };
  const run = await serve(t, [
    ['POST', sourcePath + '/messages', { ...failure, turnMessageId: 'other' }],
    [
      'GET',
      sourcePath + '?limit=50&events=0&paged=1&source=conversation',
      { ...failure, turnMessageId: userMessage.id },
    ],
  ]);
  await assert.rejects(
    run('chat', 'send', '--conversation', 'source', '--request-id', 'request-id', '--text', 'test'),
    (error) => {
      const result = JSON.parse(error.stdout);
      assert.equal(result.status, 'failed');
      assert.equal(result.failureReason, failure.failureReason);
      assert.equal(result.messageId, userMessage.id);
      return true;
    },
  );
});

test('send keeps the original ID on a terminal run and never claims an uncertain steer succeeded', async (t) => {
  const message = {
    ...userMessage,
    steering: { runId: 'previous', receipt: { status: 'unknown' } },
  };
  const page = {
    messages: [message],
    runs: [{ runId: 'previous', trigger: { kind: 'session' }, status: 'succeeded' }],
  };
  const run = await serve(t, [['POST', sourcePath + '/messages', page]]);
  await assert.rejects(
    run(
      'chat',
      'send',
      '--conversation',
      'source',
      '--request-id',
      'request-id',
      '--text',
      'test',
      '--wait-seconds',
      '1',
    ),
    (error) => {
      const result = JSON.parse(error.stdout);
      assert.equal(result.status, 'source_unconfirmed');
      assert.equal(result.runId, 'previous');
      assert.equal(result.messageId, userMessage.id);
      assert.match(result.hint, /chat history/);
      return true;
    },
  );
});

test('send follows a requeued sidechat turn and prefers its final answer over preliminary output', async (t) => {
  const turn = {
    runId: 'new',
    trigger: { kind: 'human', messageId: userMessage.id },
    status: 'succeeded',
  };
  const run = await serve(t, [
    [
      'POST',
      sourcePath + '/messages',
      {
        messages: [{ ...userMessage, steering: { runId: 'old', receipt: { status: 'unknown' } } }],
        runs: [],
      },
    ],
    [
      'GET',
      sourcePath + '?limit=50&events=0&paged=1&source=conversation',
      {
        purpose: 'history',
        messages: [userMessage, { role: 'assistant', runId: 'new', text: 'I will check.' }],
        runs: [turn],
      },
    ],
    [
      'GET',
      sourcePath + '/runs/new',
      {
        ...turn,
        messages: [
          {
            role: 'assistant',
            phase: 'commentary',
            content: [{ type: 'text', text: 'Checking...' }],
          },
          { role: 'assistant', phase: 'final_answer', content: [{ type: 'text', text: 'Done.' }] },
        ],
      },
    ],
  ]);
  const result = await run(
    'chat',
    'send',
    '--conversation',
    'source',
    '--request-id',
    'request-id',
    '--text',
    'test',
  );
  assert.equal(result.reply, 'Done.');
  assert.equal(result.status, 'succeeded');
  assert.equal(result.runId, 'new');
  assert.equal(result.steering, undefined);
});

// Keep real pipes for observation while simulating the terminal flags on all platforms.
function terminalSend(env, redirected, ...flags) {
  const setup = ['stdin', 'stdout', 'stderr']
    .filter((stream) => stream !== redirected)
    .map((stream) => `process.${stream}.isTTY = true;`)
    .join('\n');
  const preload = '--import=data:text/javascript,' + encodeURIComponent(setup);
  const args = ['chat', 'send', '--conversation', 'source', '--request-id', 'request-id'];
  return execute(process.execPath, [preload, cli, ...args, '--text', 'check', ...flags], {
    env,
    timeout: 8000,
  });
}

test('terminal send shows live replies and tool transitions once before the run ends', async (t) => {
  const runId = 'current';
  const turn = { runId, status: 'running', trigger: { kind: 'human', messageId: userMessage.id } };
  const done = { ...turn, status: 'succeeded' };
  const tool = { callId: 'call', name: 'tasks_list' };
  const started = {
    runId,
    event: { ...tool, sequence: 1, type: 'tool_started', input: 'private' },
  };
  const finished = {
    runId,
    event: { ...tool, sequence: 2, type: 'tool_completed', failed: false, output: 'private' },
  };
  const messages = [
    userMessage,
    { id: 'report', role: 'assistant', runId, source: { kind: 'goal', runId }, text: 'private' },
    { id: 'earlier', role: 'assistant', runId: 'other', text: 'private' },
    { id: 'note', role: 'assistant', runId, text: '\x1b[2JChecking the task' },
  ];
  const active = {
    messages,
    runs: [turn],
    runId,
    status: 'running',
    events: [{ runId: 'other', event: { ...started.event, name: 'private' } }, started],
  };
  const result = { ...tool, type: 'tool_result', isError: false, content: 'private' };
  const missed = { ...result, callId: 'missed', name: 'tasks_get', isError: true };
  const answer = {
    role: 'assistant',
    phase: 'final_answer',
    content: [{ type: 'text', text: 'Done.' }],
  };
  const page = sourcePath + '?limit=50&paged=1&source=conversation';
  const finalPage = Promise.withResolvers();
  const env = await gatewayEnv(t, [
    ['POST', sourcePath + '/messages', active],
    ['GET', page, { ...active, events: [...active.events, finished] }],
    ['GET', page, finalPage.promise],
    [
      'GET',
      sourcePath + '/runs/current',
      { ...done, messages: [{ role: 'tool', content: [result, missed] }, answer] },
    ],
  ]);
  const command = terminalSend(env);
  let progress = '';
  // Hold the terminal snapshot until the user can see both the message and the tool outcome.
  function onProgress(chunk) {
    progress += chunk;
    if (progress.includes('Checking the task') && /✓\s+tasks_list/.test(progress))
      finalPage.resolve({
        messages: [...messages, { id: 'answer', role: 'assistant', runId, text: 'Done.' }],
        runs: [done],
        events: [],
      });
  }
  command.child.stdout.setEncoding('utf8').on('data', onProgress);
  command.child.stderr.setEncoding('utf8').on('data', onProgress);
  const { stdout, stderr } = await command;
  assert.deepEqual(stdout.trim().split('\n'), ['Checking the task', 'Done.']);
  assert.equal(stderr.match(/tasks_list/g)?.length, 2);
  assert.match(stderr, /→\s+tasks_list.*✓\s+tasks_list.*✗\s+tasks_get/s);
  assert.doesNotMatch(stderr, /private|\x1b\[2J/);
});

test('terminal send prints an already delivered answer once and skips the private closing note', async (t) => {
  const turn = { runId: 'current', trigger: { kind: 'human', messageId: userMessage.id } };
  const message = {
    id: 'answer',
    role: 'assistant',
    source: { kind: 'speak', runId: turn.runId },
    text: 'Already delivered.',
  };
  const page = { messages: [userMessage, message], events: [] };
  const done = { ...turn, status: 'succeeded' };
  const note = {
    role: 'assistant',
    phase: 'final_answer',
    content: [{ type: 'text', text: 'Private closing note' }],
  };
  const env = await gatewayEnv(t, [
    ['POST', sourcePath + '/messages', { ...page, runs: [{ ...turn, status: 'running' }] }],
    ['GET', sourcePath + '?limit=50&paged=1&source=conversation', { ...page, runs: [done] }],
    ['GET', sourcePath + '/runs/current', { ...done, messages: [note] }],
  ]);
  const { stdout, stderr } = await terminalSend(env);
  assert.equal(stdout.trim(), message.text);
  assert.doesNotMatch(stderr, /Already delivered|Private closing note/);
});

test('a terminal snapshot delivers every visible reply in order, once per message ID', async (t) => {
  const turn = {
    runId: 'r',
    status: 'succeeded',
    trigger: { kind: 'human', messageId: userMessage.id },
  };
  const speak = { role: 'assistant', source: { kind: 'speak', runId: turn.runId } };
  const first = { ...speak, id: 'first', text: 'Checking.' };
  const page = {
    purpose: 'main',
    messages: [
      userMessage,
      first,
      { ...speak, id: 'second', text: 'Done.' },
      { ...speak, id: 'third', text: 'Done.' },
    ],
    runs: [turn],
    events: [],
  };
  for (const json of [false, true]) {
    const env = await gatewayEnv(t, [
      [
        'POST',
        sourcePath + '/messages',
        { ...page, messages: [userMessage, first], runs: [{ ...turn, status: 'running' }] },
      ],
      [
        'GET',
        sourcePath + '?limit=50&' + (json ? 'events=0&' : '') + 'paged=1&source=conversation',
        // The original trigger can scroll off the latest page before the run ends.
        json ? { ...page, messages: page.messages.slice(1) } : page,
      ],
      ['GET', sourcePath + '/runs/r', { ...turn, messages: [] }],
    ]);
    const { stdout } = await terminalSend(env, json ? 'stdout' : undefined);
    assert.equal(json ? JSON.parse(stdout).reply : stdout.trim(), 'Checking.\nDone.\nDone.');
  }
});

test('main and goal chat never use an undelivered native final as the public answer', async (t) => {
  const turn = {
    runId: 'r',
    status: 'succeeded',
    trigger: { kind: 'human', messageId: userMessage.id },
  };
  const note = {
    role: 'assistant',
    phase: 'final_answer',
    content: [{ type: 'text', text: 'Internal note' }],
  };
  for (const purpose of ['main', 'goal']) {
    for (const json of [false, true]) {
      const env = await gatewayEnv(t, [
        [
          'POST',
          sourcePath + '/messages',
          { purpose, messages: [userMessage], runs: [turn], events: [] },
        ],
        ['GET', sourcePath + '/runs/r', { ...turn, messages: [note] }],
      ]);
      const { stdout, stderr } = await terminalSend(env, json ? 'stdout' : undefined);
      assert.doesNotMatch(stdout + stderr, /Internal note/);
      assert.equal(json ? JSON.parse(stdout).reply : stdout, '');
      assert.match(json ? JSON.parse(stdout).hint : stderr, /chat history/);
    }
  }
});

test('send preserves a single JSON response for redirected streams, --json and immediate return', async (t) => {
  const turn = {
    runId: 'current',
    status: 'succeeded',
    trigger: { kind: 'human', messageId: userMessage.id },
  };
  const reply = { id: 'reply', role: 'assistant', runId: turn.runId, text: 'Done.' };
  const page = { messages: [userMessage, reply], runs: [turn], events: [] };
  for (const [redirected, ...flags] of [
    ['stdout'],
    ['stderr'],
    ['stdin'],
    [null, '--json'],
    [null, '--wait-seconds', '0'],
  ]) {
    const immediate = flags.includes('--wait-seconds');
    const responses = [['POST', sourcePath + '/messages', page]];
    if (!immediate)
      responses.push(['GET', sourcePath + '/runs/current', { ...turn, messages: [] }]);
    const env = await gatewayEnv(t, responses);
    const { stdout, stderr } = await terminalSend(env, redirected, ...flags);
    assert.equal(stderr, '');
    assert.deepEqual(JSON.parse(stdout), {
      status: immediate ? 'accepted' : 'succeeded',
      conversationId: 'source',
      runId: 'current',
      messageId: userMessage.id,
      requestId: userMessage.clientMessageId,
      ...(!immediate && { reply: 'Done.' }),
    });
  }
});

test('task list identifies the default view and offers all tasks without a second request', async (t) => {
  const run = await serve(t, [['GET', '/v1/tasks?limit=20&view=needs_me', { items: [] }]]);
  const page = await run('task', 'list');
  assert.equal(page.view, 'needs_me');
  assert.match(page.hint, /hh task list --view all/);
});

test('history and run views keep tool outcomes and omit internal message bodies and secrets', async (t) => {
  const summary = {
    runId: 'r',
    status: 'succeeded',
    trigger: { kind: 'session', summary: 'private' },
  };
  const run = await serve(t, [
    [
      'GET',
      sourcePath + '?limit=20&events=0&paged=1&source=conversation',
      {
        messages: [
          { role: 'assistant', source: { kind: 'goal' }, text: 'private' },
          { role: 'assistant', origin: 'session', text: 'private' },
          { role: 'assistant', source: { kind: 'speak', runId: 'r' }, text: 'Public reply' },
        ],
        runs: [summary],
      },
    ],
    [
      'GET',
      sourcePath + '/runs/r',
      {
        ...summary,
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'tool_call', callId: 'first', name: 'tasks_create', arguments: 'private' },
            ],
          },
          {
            role: 'tool',
            content: [
              {
                type: 'tool_result',
                callId: 'first',
                name: 'tasks_create',
                isError: false,
                content: 'private',
              },
            ],
          },
        ],
      },
    ],
  ]);
  const page = await run('chat', 'history', '--conversation', 'source');
  assert.deepEqual(
    page.items.map((item) => item.text),
    ['Public reply'],
  );
  const detail = await run('chat', 'run', page.items[0].runId, '--conversation', 'source');
  assert.deepEqual(detail.steps, [{ callId: 'first', name: 'tasks_create', status: 'succeeded' }]);
  assert.doesNotMatch(JSON.stringify([page, detail]), /private/);
});
