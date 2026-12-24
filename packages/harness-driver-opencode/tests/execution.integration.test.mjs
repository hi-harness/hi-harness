import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { Harness } from '@hi-harness/harness-adapter';
import { OpenCodeDriver } from '@hi-harness/harness-driver-opencode';

async function serverFor(fn, action) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    await fn(req, res, body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  try {
    await action(url);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}
const reply = (res, value) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(value));
};

test('OpenCode registers custom models in the managed workspace without changing global config or auth', async () => {
  const requests = [];
  const writes = [];
  await serverFor(
    (req, res) => {
      const url = new URL(req.url, 'http://local');
      requests.push([req.method, url.pathname, url.searchParams.get('directory')]);
      reply(res, url.pathname === '/provider' ? { all: [], connected: [], default: {} } : true);
    },
    async (baseUrl) => {
      const driver = new OpenCodeDriver({
        baseUrl,
        directory: '/workspace',
        customModels: [
          {
            id: 'local',
            provider: 'hh-test',
            protocol: 'chat-completions',
            baseUrl: 'http://127.0.0.1:8000/v1',
            apiKey: 'fixture',
          },
        ],
        writeProviders: async (providers) => {
          writes.push(providers);
        },
      });
      await driver.listModels();
      await driver.listModels();
      assert.equal(writes.length, 1);
      assert.equal(writes[0]['hh-test'].options.apiKey, 'fixture');
      assert.deepEqual(requests, [
        ['POST', '/instance/dispose', '/workspace'],
        ['GET', '/provider', '/workspace'],
        ['GET', '/provider', '/workspace'],
      ]);
    },
  );
});

test('OpenCode recovers a lost HTTP result by exact native parent ID without redispatch', async () => {
  let runId;
  let dispatched = 0;
  let ready = false;
  await serverFor(
    (req, res, body) => {
      if (req.method === 'GET' && new URL(req.url, 'http://local').pathname === '/global/health')
        return reply(res, { healthy: true, version: 'fixture' });
      if (req.url.startsWith('/session?')) return reply(res, { id: 'ses_one' });
      if (req.method === 'POST') {
        dispatched++;
        runId = body.messageID;
        assert.match(runId, /^msg_[a-f0-9]{12}.{14}$/);
        return res.destroy();
      }
      reply(res, [
        {
          info: {
            id: 'other',
            sessionID: 'ses_one',
            parentID: 'other-run',
            role: 'assistant',
            finish: 'stop',
          },
          parts: [{ type: 'text', text: 'wrong' }],
        },
        ...(ready
          ? [
              {
                info: {
                  id: 'answer',
                  sessionID: 'ses_one',
                  parentID: runId,
                  role: 'assistant',
                  finish: 'stop',
                },
                parts: [{ type: 'text', text: 'recovered' }],
              },
            ]
          : []),
      ]);
    },
    async (baseUrl) => {
      const h = new Harness(new OpenCodeDriver({ baseUrl, directory: '/workspace' }));
      const s = await h.createConversation();
      assert.equal((await h.run(s.id, 'once')).status, 'unknown');
      assert.equal((await h.reconcileRun(s.id)).status, 'unknown');
      ready = true;
      assert.equal((await h.reconcileRun(s.id)).text, 'recovered');
      assert.equal(dispatched, 1);
      await h.dispose();
    },
  );
});
