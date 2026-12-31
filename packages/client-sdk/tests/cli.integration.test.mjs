import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const execute = promisify(execFile);
const token = 'cli-test-account-token';

async function serve(t, responses) {
  const remaining = [...responses];
  const server = createServer(async (request, response) => {
    try {
      const [method, path, output, expectedBody, status = 200] = remaining.shift();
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
      response.end(JSON.stringify(output));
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

test('status reads the selected Gateway without printing identity or extra fields', async (t) => {
  const external = { protocolVersion: 1, execution: 'external', persistence: 'sqlite' };
  const unconfigured = { protocolVersion: 1, execution: 'unconfigured', persistence: 'injected' };
  const run = await serve(t, [
    ['GET', '/v1/status', { ...external, scope: { accountId: 'private' }, secret: token }],
    ['GET', '/v1/status', unconfigured],
  ]);
  assert.deepEqual(await run('status', '--json'), external);
  assert.deepEqual(await run('status'), unconfigured);
});

test('status rejects invalid responses and keeps Gateway errors private', async (t) => {
  const error = { code: token, message: 'private', requestId: 'private' };
  const run = await serve(t, [
    ['GET', '/v1/status', { protocolVersion: 1, execution: token, persistence: 'sqlite' }],
    ['GET', '/v1/status', undefined],
    ['GET', '/v1/status', { error }, undefined, 401],
  ]);
  const invalid = { code: 1, stdout: '', stderr: /^Invalid Gateway status response\s*$/ };
  await assert.rejects(run('status'), invalid);
  await assert.rejects(run('status', '--json'), invalid);
  await assert.rejects(run('status', '--json'), {
    code: 1,
    stdout: '',
    stderr: /^Gateway request failed \(HTTP 401\)\s*$/,
  });
});

test('status help and argument checks work without a configured Gateway', async () => {
  const env = { ...process.env, HH_URL: '', HH_API_TOKEN: '' };
  const run = (...args) => execute(process.execPath, [cli, 'status', ...args], { env });
  assert.match((await run('--help')).stdout, /hh status \[--json\]/);
  for (const args of [['extra'], ['--unknown'], ['--json', 'extra']]) {
    await assert.rejects(run(...args), {
      code: 1,
      stdout: '',
      stderr: /^Usage: hh status \[--json\]\s*$/,
    });
  }
  await assert.rejects(run('--json'), { code: 1, stdout: '', stderr: /HH_URL is required/ });
});

test('connector lists the selected Agent connections and inspects an exact ID', async (t) => {
  const path = '/v1/connections';
  const connected = {
    connectionId: 'work',
    pluginId: 'inbox',
    applicationId: 'mail',
    state: 'connected',
  };
  const expired = {
    connectionId: 'work-2',
    pluginId: 'inbox',
    applicationId: 'mail',
    state: 'reauthorization_required',
    lastError: 'insufficient_scope',
    missingPermissionSources: ['calendar'],
  };
  const entries = [
    { ...connected, identity: { name: 'Private mailbox' } },
    { ...expired, account: 'Personal account' },
  ];
  const run = await serve(t, [
    ['GET', path, []],
    ['GET', path, entries],
    ['GET', path, entries],
    ['GET', path, entries],
    ['GET', path, entries],
  ]);
  assert.deepEqual(await run('connector', 'list'), []);
  assert.deepEqual(await run('connector', 'list', '--json'), [connected, expired]);
  assert.deepEqual(await run('connector', 'status', 'work-2'), expired);
  assert.deepEqual(await run('connector', 'status', 'work', '--json'), connected);
  await assert.rejects(run('connector', 'status', 'inbox'), {
    code: 1,
    stdout: '',
    stderr: /Connection not found/,
  });
});

test('connector status can address saved IDs that look like options', async (t) => {
  const entries = ['-mac', '--help', '--json'].map((connectionId) => ({
    connectionId,
    pluginId: 'macos-notifications',
    state: 'disconnected',
  }));
  const run = await serve(
    t,
    Array.from({ length: 4 }, () => ['GET', '/v1/connections', entries]),
  );
  const listed = await run('connector', 'list');
  assert.deepEqual(listed, entries);
  for (const entry of listed)
    assert.deepEqual(
      await run('connector', 'status', '--id=' + entry.connectionId, '--json'),
      entry,
    );
});

test('connector validates the command, ID and trailing JSON flag before connecting', async (t) => {
  const run = await serve(t, []);
  for (const args of [
    [],
    ['connect', 'work'],
    ['list', 'extra'],
    ['list', '--json', '--json'],
    ['status'],
    ['status', '--json'],
    ['status', '--id='],
    ['status', '--bad'],
    ['status', '--id=work', '--id=home'],
    ['status', ' '],
    ['status', 'work', '--js'],
  ]) {
    await assert.rejects(run('connector', ...args), {
      code: 1,
      stdout: '',
      stderr: /Usage: hh connector/,
    });
  }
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
        status: 'succeeded',
        messages: [
          {
            role: 'assistant',
            phase: 'commentary',
            content: [{ type: 'text', text: 'Checking...' }],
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
