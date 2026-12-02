import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { Harness } from '@hh/harness-adapter';
import { OpenClawDriver } from '@hh/harness-driver-openclaw';
async function gateway(action, run) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => server.once('listening', r));
  const requests = [];
  server.on('connection', (socket) => {
    const send = (value) => socket.send(JSON.stringify(value));
    send({
      type: 'event',
      event: 'connect.challenge',
      payload: { nonce: 'synthetic_nonce', ts: Date.now() },
    });
    socket.on('message', async (bytes) => {
      const request = JSON.parse(bytes.toString());
      requests.push(request);
      const reply = (result) => send({ type: 'res', id: request.id, ok: true, payload: result });
      if (request.method === 'connect') {
        assert.equal(request.params.auth.token, 'synthetic');
        reply({
          type: 'hello-ok',
          protocol: 3,
          server: { version: 'synthetic', connId: 'one' },
          features: {
            methods: ['sessions.create', 'chat.send', 'chat.abort'],
            events: ['chat', 'agent'],
          },
          auth: { scopes: ['operator.read', 'operator.write'] },
          snapshot: {},
          policy: { maxPayload: 524288, maxBufferedBytes: 524288, tickIntervalMs: 30000 },
        });
      } else await action(request, reply, send);
    });
  });
  let h;
  try {
    h = new Harness(
      new OpenClawDriver({
        url: 'ws://127.0.0.1:' + server.address().port,
        token: 'synthetic',
        timeoutMs: 1000,
      }),
    );
    await run(h, requests);
  } finally {
    await h?.dispose();
    for (const client of server.clients) client.terminate();
    await new Promise((r) => server.close(r));
  }
}
test('OpenClaw retains a late exact terminal event for read-only reconciliation', async () => {
  let deliver;
  let runId;
  await gateway(
    (request, reply, send) => {
      if (request.method === 'sessions.create') {
        reply({ key: request.params.key, sessionId: 'native_uuid' });
        return;
      }
      assert.equal(request.method, 'chat.send');
      runId = request.params.idempotencyKey;
      deliver = (sessionKey = request.params.sessionKey) => {
        send({
          type: 'event',
          event: 'agent',
          payload: {
            runId,
            sessionKey,
            stream: 'assistant',
            data: { itemId: 'late-answer', text: 'late result' },
          },
        });
        send({
          type: 'event',
          event: 'chat',
          payload: {
            runId,
            sessionKey,
            state: 'final',
            message: { content: 'earlier update\n\nlate result' },
          },
        });
      };
      // Simulate a lost acceptance receipt, not an accepted long-running Run.
    },
    async (h, requests) => {
      const s = await h.createConversation();
      assert.equal((await h.run(s.id, 'once')).status, 'unknown');
      deliver('different-session');
      await new Promise((r) => setTimeout(r, 10));
      assert.equal((await h.reconcileRun(s.id)).status, 'unknown');
      deliver();
      let result;
      for (let n = 0; n < 20; n++) {
        await new Promise((r) => setTimeout(r, 10));
        result = await h.reconcileRun(s.id);
        if (result.status !== 'unknown') break;
      }
      assert.equal(result.text, 'late result');
      assert.equal(h.getSession(s.id).outcomeUnknown, false);
      assert.equal(requests.filter((r) => r.method === 'chat.send').length, 1);
    },
  );
});
