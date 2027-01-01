import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import extension from '../dist/pi-extension.js';

test('Pi extension forwards reasoning and compat to registerProvider and preserves supportsStrictMode', async (t) => {
  const models = [
    {
      id: 'gem',
      provider: 'hh-gem',
      protocol: 'gemini',
      baseUrl: 'https://example.invalid/path/v1beta/',
      apiKey: '!test$literal',
      capabilities: { imageInput: false },
      maxInputTokens: 8192,
      maxOutputTokens: 2048,
      compat: { supportsReasoningEffort: true },
    },
    {
      id: 'ant',
      provider: 'hh-ant',
      protocol: 'anthropic-messages',
      baseUrl: 'https://example.invalid/path/v1',
      contextWindow: 8192,
      maxInputTokens: 6000,
    },
    {
      id: 'plain-model',
      provider: 'hh-plain',
      protocol: 'chat-completions',
      baseUrl: 'https://models.example.invalid/v1',
    },
    {
      id: 'deepseek-r',
      contextWindow: 200000,
      provider: 'hh-deepseek',
      protocol: 'chat-completions',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKey: 'local-key',
      reasoning: true,
      compat: {
        supportsReasoningEffort: true,
        thinkingFormat: 'deepseek',
      },
    },
    {
      id: 'openai-reasoning',
      provider: 'hh-openai',
      protocol: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      reasoning: true,
      compat: {
        supportsReasoningEffort: true,
      },
    },
  ];

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'bootstrap') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          token: 'session-token',
          configuration: { models, tools: [], shell: false },
        }),
      );
      return;
    }
    if (body.method === 'ready') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const { port } = server.address();
  process.env.HH_PI_EXTENSION_URL = `http://127.0.0.1:${port}/`;
  process.env.HH_PI_EXTENSION_TOKEN = 'test-bootstrap-token';

  const registered = new Map();
  const mockPi = {
    registerProvider(provider, config) {
      registered.set(provider, config);
    },
    registerTool() {},
    on() {},
  };

  await extension(mockPi);

  const gem = registered.get('hh-gem');
  assert.equal(gem.baseUrl, 'https://example.invalid/path/v1beta');
  assert.equal(gem.api, 'google-generative-ai');
  assert.equal(gem.apiKey, '$!test$$literal');
  assert.equal(gem.models[0].contextWindow, 16384);
  assert.equal(gem.models[0].maxTokens, 2048);
  assert.deepEqual(gem.models[0].input, ['text']);
  assert.equal('compat' in gem.models[0], false);
  const ant = registered.get('hh-ant');
  assert.equal(ant.baseUrl, 'https://example.invalid/path');
  assert.equal(ant.api, 'anthropic-messages');
  assert.deepEqual(ant.models[0].input, ['text', 'image']);
  assert.equal(ant.models[0].contextWindow, 8192);
  assert.equal(ant.models[0].maxTokens, 4096);
  const plain = registered.get('hh-plain')?.models[0];
  assert.equal(plain.contextWindow, 16384);
  assert.equal(plain.maxTokens, 4096);
  assert.equal(plain.reasoning, false);
  assert.equal('compat' in plain, false);

  const deepseek = registered.get('hh-deepseek')?.models[0];
  assert.equal(deepseek.contextWindow, 200000);
  assert.equal(deepseek.reasoning, true);
  assert.deepEqual(deepseek.compat, {
    supportsReasoningEffort: true,
    thinkingFormat: 'deepseek',
  });

  const openai = registered.get('hh-openai')?.models[0];
  assert.equal(openai.reasoning, true);
  assert.deepEqual(openai.compat, {
    supportsStrictMode: true,
    supportsReasoningEffort: true,
  });
});
