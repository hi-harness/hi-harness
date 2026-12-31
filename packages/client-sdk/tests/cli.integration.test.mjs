import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const execute = promisify(execFile);

async function healthServer(t, handler) {
  const server = createServer((request, response) => {
    assert.equal(request.method, 'GET');
    assert.equal(request.url, '/healthz');
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers['x-agent-id'], undefined);
    assert.equal(request.headers['x-hh-host-credential'], undefined);
    handler(response);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const env = { ...process.env, HH_URL: 'http://127.0.0.1:' + server.address().port };
  delete env.HH_API_TOKEN;
  delete env.HH_ACCOUNT_TOKEN;
  delete env.HH_AGENT_ID;
  return {
    env,
    run: (...args) => execute(process.execPath, [cli, 'health', ...args], { env, timeout: 8000 }),
  };
}

test('health probes the Gateway without credentials and requires explicit readiness only with --ready', async (t) => {
  const live = { service: 'hi-harness', status: 'ok' };
  let ready;
  const { env, run } = await healthServer(t, (res) => {
    res.end(JSON.stringify({ ...live, ready, extra: 'private' }));
  });
  assert.deepEqual(JSON.parse((await run()).stdout), { ...live, ready: null });
  await assert.rejects(run('--ready'), (error) => {
    assert.equal(error.code, 1);
    assert.deepEqual(JSON.parse(error.stdout), { ...live, ready: null });
    return true;
  });

  Object.assign(env, {
    HH_API_TOKEN: 'unused',
    HH_ACCOUNT_TOKEN: 'unused',
    HH_AGENT_ID: 'test-agent',
  });
  ready = false;
  assert.deepEqual(JSON.parse((await run('--json')).stdout), { ...live, ready: false });
  await assert.rejects(run('--ready', '--json'), (error) => {
    assert.equal(error.code, 1);
    assert.deepEqual(JSON.parse(error.stdout), { ...live, ready: false });
    return true;
  });
  ready = true;
  assert.deepEqual(JSON.parse((await run('--ready', '--timeout-ms', '3000')).stdout), {
    ...live,
    ready: true,
  });
});

test('health rejects invalid options before probing and bounds the entire response', async (t) => {
  let requests = 0;
  const { run } = await healthServer(t, (res) => {
    requests++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"service":"hi-harness"');
  });
  assert.match((await run('--help')).stdout, /hh health .*--ready.*--timeout-ms.*--json/);
  for (const args of [
    ['--timeout-ms', '0'],
    ['--timeout-ms', '60001'],
    ['--timeout-ms', '1', '--timeout-ms', '2'],
    ['unexpected'],
  ]) {
    await assert.rejects(run(...args), { code: 1, stdout: '' });
  }
  assert.equal(requests, 0);
  await assert.rejects(run('--timeout-ms', '500', '--json'), {
    code: 1,
    stdout: '',
    stderr: /timed out/,
  });
  assert.equal(requests, 1);
});

test('health rejects errors, invalid replies and other services without forwarding their responses', async (t) => {
  const replies = [
    [503, '{"error":"private"}'],
    [200, 'private'],
    [200, '{"service":"other","status":"ok","ready":true}'],
    [200, '{"service":"hi-harness","status":"ok","ready":"false"}'],
  ];
  let requests = 0;
  const { run } = await healthServer(t, (res) => {
    const [status, body] = replies[requests++];
    res.writeHead(status);
    res.end(body);
  });
  for (const [status] of replies) {
    await assert.rejects(run('--json'), (error) => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, status === 200 ? /Invalid Gateway health response/ : /HTTP 503/);
      assert.doesNotMatch(error.stderr, /private|other/);
      return true;
    });
  }
  assert.equal(requests, replies.length);
});

const token = 'cli-test-account-token';

async function serve(t, responses) {
  const remaining = [...responses];
  const server = createServer(async (request, response) => {
    try {
      const [method, path, output, expectedBody] = remaining.shift();
      assert.equal(request.method, method);
      assert.equal(request.url, path);
      assert.equal(request.headers.authorization, 'Bearer ' + token);
      assert.equal(request.headers['x-agent-id'], 'test-agent');
      if (expectedBody) {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        assert.deepEqual(JSON.parse(Buffer.concat(chunks)), expectedBody);
      }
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
