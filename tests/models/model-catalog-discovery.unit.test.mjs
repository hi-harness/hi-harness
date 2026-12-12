import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createRuntimeModelSettings } from '../../packages/runtime/dist/index.js';

const context = {
  scope: { tenantId: 'test', accountId: 'synthetic', agentId: 'pa' },
  principalId: 'synthetic',
  requestId: 'request',
  traceId: 'trace',
};
const settings = createRuntimeModelSettings({
  storage: { transaction: () => assert.fail('Direct key discovery must not read storage') },
  secrets: {},
  providers: [],
  assertUnused: async () => {},
});
const apiKey = 'fixture-key';
const catalog = {
  data: ['qwen-plus', 'google/gemini-2.5-flash', 'gpt-image-1', 'gpt-5', 'qwen-plus'].map((id) => ({
    id,
  })),
};

test('discoverGptModels reads compatible catalogs using GET and the supplied Bearer key', async (t) => {
  const requests = [];
  let status = 200;
  let body = JSON.stringify(catalog);
  const server = createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization });
    res.writeHead(status, { 'content-type': 'application/json' }).end(body);
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}/compatible-mode/v1/`;
  const discover = () => settings.api.discoverGptModels(context, { baseUrl, apiKey });

  assert.deepEqual(await discover(), [
    'google/gemini-2.5-flash',
    'gpt-5',
    'gpt-image-1',
    'qwen-plus',
  ]);
  for (const [responseStatus, code] of [
    [401, 'forbidden'],
    [403, 'forbidden'],
    [429, 'rate_limited'],
    [500, 'unavailable'],
  ]) {
    await t.test(`maps HTTP ${responseStatus} to ${code}`, async () => {
      status = responseStatus;
      await assert.rejects(discover, { code });
    });
  }
  await t.test('maps invalid JSON to unavailable', async () => {
    status = 200;
    body = 'invalid json';
    await assert.rejects(discover, { code: 'unavailable' });
  });
  assert.deepEqual(
    requests,
    Array.from({ length: 6 }, () => ({
      method: 'GET',
      path: '/compatible-mode/v1/models',
      authorization: 'Bearer fixture-key',
    })),
  );
});

test('discoverGptModels maps a refused connection to unavailable', async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  await new Promise((resolve) => server.close(resolve));
  await assert.rejects(settings.api.discoverGptModels(context, { baseUrl, apiKey }), {
    code: 'unavailable',
  });
});

test('discoverGptModels filters, deduplicates, and sorts Codex catalog slugs', async (t) => {
  const baseUrl = 'https://open.bigmodel.cn/api/v1';
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, baseUrl + '/models');
    return Response.json({
      models: [
        { slug: 'glm-5.4', supported_in_api: true, visibility: 'list' },
        { slug: 'glm-5-turbo' },
        { slug: 'glm-5.3', supported_in_api: true },
        { slug: 'glm-5.3', visibility: 'list' },
        { slug: 'not-supported', supported_in_api: false, visibility: 'list' },
        { slug: 'hidden', visibility: 'hide' },
        { slug: 'no-visibility', visibility: 'none' },
        { slug: 'invalid\u0000slug' },
        { slug: 'x'.repeat(257) },
      ],
    });
  });
  assert.deepEqual(await settings.api.discoverGptModels(context, { baseUrl, apiKey }), [
    'glm-5-turbo',
    'glm-5.3',
    'glm-5.4',
  ]);
});

test('discoverGptModels preserves namespaced slugs from the Vercel Codex catalog', async (t) => {
  const baseUrl = 'https://ai-gateway.vercel.sh/codex/v1';
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, baseUrl + '/models');
    return Response.json({
      models: [
        { slug: 'openai/gpt-6.2-sol', supported_in_api: true, visibility: 'list' },
        { slug: 'anthropic/claude-sonnet-4.6', supported_in_api: true, visibility: 'list' },
      ],
    });
  });
  assert.deepEqual(await settings.api.discoverGptModels(context, { baseUrl, apiKey }), [
    'anthropic/claude-sonnet-4.6',
    'openai/gpt-6.2-sol',
  ]);
});

test('discoverGptModels prefers a valid standard catalog when both formats are present', async (t) => {
  const baseUrl = 'https://open.bigmodel.cn/api/v1';
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ data: [{ id: 'standard-model' }], models: [{ slug: 'codex-model' }] }),
  );
  assert.deepEqual(await settings.api.discoverGptModels(context, { baseUrl, apiKey }), [
    'standard-model',
  ]);
});

test('discoverGptModels maps provider error bodies despite HTTP 200', async (t) => {
  const baseUrl = 'https://open.bigmodel.cn/api/v1';
  for (const [status, code] of [
    [401, 'forbidden'],
    [403, 'forbidden'],
    [429, 'rate_limited'],
    [500, 'unavailable'],
    [undefined, 'unavailable'],
  ]) {
    await t.test(`maps body code ${status} to ${code}`, async (t) => {
      const payload = status === undefined ? { success: false } : { success: false, code: status };
      t.mock.method(globalThis, 'fetch', async () => Response.json(payload));
      await assert.rejects(settings.api.discoverGptModels(context, { baseUrl, apiKey }), { code });
    });
  }
});

test('discoverGptModels still filters the OpenAI catalog to GPT chat models', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'https://api.openai.com/v1/models');
    return Response.json(catalog);
  });
  assert.deepEqual(await settings.api.discoverGptModels(context, { apiKey }), ['gpt-5']);
});
