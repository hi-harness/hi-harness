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

test('OpenCode HTTP references page within the configured directory and reject foreign IDs', async () => {
  const sessions = ['first', 'second', 'foreign'].map((id) => ({
    id,
    title: id,
    directory: id === 'foreign' ? '/elsewhere' : '/workspace',
  }));
  await serverFor(
    (req, res) => {
      const { pathname, searchParams } = new URL(req.url, 'http://local');
      assert.equal(req.method, 'GET');
      assert.equal(searchParams.get('directory'), '/workspace');
      if (pathname === '/global/health') return reply(res, { healthy: true });
      if (pathname === '/session')
        return reply(
          res,
          sessions
            .filter((s) => s.title.includes(searchParams.get('search') ?? ''))
            .slice(0, Number(searchParams.get('limit'))),
        );
      if (pathname === '/session/second/message')
        return reply(res, [
          {
            info: { role: 'user', sessionID: 'second', id: 'a' },
            parts: [{ type: 'text', text: 'Question' }],
          },
          {
            info: { role: 'assistant', sessionID: 'second', id: 'b', time: { completed: 10 } },
            parts: [
              { type: 'reasoning', text: 'hidden' },
              { type: 'text', text: 'Answer' },
            ],
          },
        ]);
      return reply(
        res,
        sessions.find((s) => pathname === '/session/' + s.id),
      );
    },
    async (baseUrl) => {
      const h = new Harness(new OpenCodeDriver({ baseUrl, directory: '/workspace' }));
      try {
        const first = await h.searchReferences({ limit: 1 });
        assert.equal(first.nextCursor, '1');
        const second = await h.searchReferences({ cursor: first.nextCursor });
        assert.deepEqual(second, await h.searchReferences({ query: 'second' }));
        assert.equal(second.items.length, 1);
        assert.equal(
          (await h.readReference(second.items[0].id)).content,
          '用户：\nQuestion\n\n助手：\nAnswer',
        );
        await assert.rejects(h.readReference('foreign'), { code: 'unavailable' });
      } finally {
        await h.dispose();
      }
    },
  );
});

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
          {
            id: 'small',
            provider: 'hh-small',
            protocol: 'responses',
            baseUrl: 'http://127.0.0.1:8000/v1',
            contextWindow: 8192,
          },
          {
            id: 'large',
            provider: 'hh-large',
            protocol: 'responses',
            baseUrl: 'http://127.0.0.1:8000/v1',
            contextWindow: 200000,
            maxInputTokens: 150000,
            maxOutputTokens: 32000,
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
      assert.equal('limit' in writes[0]['hh-test'].models.local, false);
      assert.deepEqual(writes[0]['hh-small'].models.small.limit, { context: 8192, output: 4096 });
      assert.deepEqual(writes[0]['hh-large'].models.large.limit, {
        context: 200000,
        input: 150000,
        output: 32000,
      });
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

test('OpenCode HTTP leaves external configuration alone and retires only the current managed overlay', async () => {
  const calls = [];
  const writes = [];
  const model = {
    id: 'fixture',
    provider: 'hh-user-fixture',
    protocol: 'responses',
    baseUrl: 'https://example.invalid/v1',
    maxInputTokens: 8192,
  };
  await serverFor(
    (req, res) => {
      calls.push(req.method);
      reply(res, req.method === 'GET' ? { all: [], connected: [], default: {} } : true);
    },
    async (baseUrl) => {
      const options = { baseUrl, directory: '/example', customModels: [model] };
      const external = new OpenCodeDriver(options);
      assert.deepEqual(await external.listModels(), []);
      await external.dispose();
      assert.deepEqual(calls, ['GET']);
      assert.throws(
        () => new OpenCodeDriver({ ...options, customModels: [{ ...model, protocol: 'gemini' }] }),
        /Unsupported/,
      );
      const writeProviders = async (providers, remove) => {
        writes.push({ providers, remove });
      };
      const a = new OpenCodeDriver({ ...options, writeProviders });
      const b = new OpenCodeDriver({ ...options, writeProviders });
      await a.listModels();
      await b.listModels();
      await a.dispose();
      assert.equal(writes.length, 2);
      assert.equal('limit' in writes[0].providers[model.provider].models.fixture, false);
      await b.dispose();
      assert.deepEqual(writes.at(-1), { providers: {}, remove: [model.provider] });
    },
  );
});

test('OpenCode ACP uses independent env references with the verified provider packages', async () => {
  const { OpenCodeAcpDriver } = await import('../dist/adapters/acp.js');
  const { httpModelProtocols, acpModelProtocols, modelProtocols } = await import(
    '../dist/build.js'
  );
  assert.deepEqual(httpModelProtocols, ['responses', 'chat-completions']);
  assert.deepEqual(modelProtocols, httpModelProtocols);
  const packages = [
    '@ai-sdk/openai',
    '@ai-sdk/openai-compatible',
    '@ai-sdk/anthropic',
    '@ai-sdk/google',
  ];
  assert.deepEqual(acpModelProtocols, [
    'responses',
    'chat-completions',
    'anthropic-messages',
    'gemini',
  ]);
  const customModels = acpModelProtocols.map((protocol, i) => ({
    id: 'fixture',
    provider: 'hh-' + i,
    apiKey: 'fixture-secret-' + i,
    protocol,
    baseUrl: 'https://example.invalid/prefix/v1',
    ...[
      {
        contextWindow: 8192,
        maxInputTokens: 6000,
        maxOutputTokens: 2048,
        capabilities: { toolCalling: false },
      },
      { maxInputTokens: 8192 },
      {},
      { contextWindow: 200000 },
    ][i],
  }));
  const driver = new OpenCodeAcpDriver({
    transport: 'acp',
    directory: process.cwd(),
    customModels,
    env: {},
  });
  const env = driver.options.env;
  assert.ok(!env.OPENCODE_CONFIG_CONTENT.includes('fixture-secret'));
  const { providers } = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  for (const [i, m] of customModels.entries()) {
    const p = providers[m.provider];
    assert.equal(p.package, packages[i]);
    assert.deepEqual(
      p.models.fixture.limit,
      [
        { context: 8192, input: 6000, output: 2048 },
        { input: 8192 },
        undefined,
        { context: 200000 },
      ][i],
    );
    assert.equal(p.models.fixture.capabilities.tools, i !== 0);
    assert.equal(
      p.settings.baseURL,
      'https://example.invalid/prefix/' + (i === 3 ? 'v1beta' : 'v1'),
    );
    assert.equal(env[p.settings.apiKey.match(/^\{env:(.+)\}$/)[1]], m.apiKey);
  }
  await driver.dispose();
});
