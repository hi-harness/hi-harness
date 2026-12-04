import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ApplicationError } from '../../packages/contracts/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import { createDebugExecution, debugContext } from '../../packages/conversations/dist/debug.js';
import { startGateway } from '../../packages/gateway/dist/index.js';

const alice = {
  scope: { tenantId: 't1', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};
async function eventually(check, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Condition not reached');
}
async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'hh-mvp-'));
  const storage = await openSqliteStorage(path.join(directory, 'state.sqlite'));
  const execution = createDebugExecution(storage, 0);
  const conversations = createConversationService({
    storage,
    execution,
    context: debugContext,
    runtimeProfileId: 'debug',
    pollIntervalMs: 20,

    authorizeDispatch: async () => undefined,
  });
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0, allowedOrigins: ['http://127.0.0.1:4318'], syncIntervalMs: 20 },
    {
      conversations,
      debug: true,
      status: { protocolVersion: 1, persistence: 'sqlite', execution: 'debug_echo' },
      authenticate: async (token) => {
        if (token === 'alice') return alice;
        if (token === 'bob')
          return { ...alice, principalId: 'bob', scope: { ...alice.scope, accountId: 'bob' } };
        if (token === 'other-workspace')
          return { ...alice, scope: { ...alice.scope, accountId: 'w2', agentId: 'default' } };
        throw new ApplicationError('unauthenticated', 'Invalid token');
      },
    },
  );
  let stopped = false;
  async function close() {
    if (stopped) return;
    stopped = true;
    await gateway.close();
    await conversations.close();
    await storage.close();
  }
  t.after(async () => {
    await close();
    await rm(directory, { recursive: true, force: true });
  });
  await conversations.resume(alice);
  const request = async (method, route, body, token = 'alice') => {
    const response = await fetch(gateway.url + route, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const create = async () =>
    (
      await request('POST', '/v1/conversations', {
        clientConversationId: randomUUID(),
        title: 'test',
      })
    ).body;
  const send = async (id, text = 'hello', clientMessageId = randomUUID()) =>
    request('POST', '/v1/conversations/' + id + '/messages', { text, clientMessageId });
  return { storage, execution, conversations, gateway, request, create, send, directory, close };
}
async function socket(url, cursor, token = 'alice', mode) {
  const ws = new WebSocket(url.replace('http', 'ws') + '/v1/sync');
  const events = [];
  ws.addEventListener('message', (event) => events.push(JSON.parse(event.data)));
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.send(
    JSON.stringify({
      type: 'auth',
      token,
      ...(cursor ? { cursor } : {}),
      ...(mode ? { mode } : {}),
    }),
  );
  return { ws, events, wait: (predicate) => eventually(() => events.find(predicate)) };
}

test('a controlled storage pause fences new HTTP writes before Gateway shutdown', async (t) => {
  const f = await fixture(t);
  const { conversationId } = await f.create();
  f.gateway.beginDrain();
  f.conversations.pauseDispatch();
  assert.equal((await f.send(conversationId, 'must not be accepted')).status, 503);
  const snapshot = await f.conversations.snapshot(alice);
  assert.equal(JSON.stringify(snapshot).includes('must not be accepted'), false);
});

test('HTTP and WS scope isolation, validation and Origin checks', async (t) => {
  const f = await fixture(t);
  const { conversationId } = await f.create();
  await f.send(conversationId, 'private');
  assert.equal((await f.request('GET', '/v1/status', undefined, 'wrong')).status, 401);
  for (const token of ['bob', 'other-workspace']) {
    assert.equal(
      (await f.request('GET', '/v1/conversations/' + conversationId, undefined, token)).status,
      404,
    );
    const other = await socket(f.gateway.url, undefined, token);
    t.after(() => other.ws.close());
    assert.equal(
      (await other.wait((event) => event.type === 'snapshot')).snapshot.messages.length,
      0,
    );
  }
  assert.equal((await f.send(conversationId, '')).status, 400);
  assert.equal(
    (await f.request('GET', '/v1/conversations/' + conversationId + '/messages?limit=NaN')).status,
    400,
  );
  const response = await fetch(f.gateway.url + '/v1/status', {
    headers: { Origin: 'https://untrusted.example', Authorization: 'Bearer alice' },
  });
  assert.equal(response.status, 403);
});

test('gateway rejects a non-loopback listener without explicit TLS and service authentication', async () => {
  await assert.rejects(startGateway({ host: '0.0.0.0', port: 0 }), /requires TLS/);
  await assert.rejects(
    startGateway({ host: '0.0.0.0', port: 0, publicUrl: 'http://127.0.0.1', tls: {} }),
    /HTTPS origin/,
  );
  await assert.rejects(
    startGateway({ host: '0.0.0.0', port: 0, publicUrl: 'https://localhost', tls: {} }),
    /authentication/,
  );
});
