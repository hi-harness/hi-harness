import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOpenAiDecisionProvider } from '../../plugins/decisions/openai/dist/index.js';
import {
  createDecisionModelSettings,
  installedPlugins,
} from '../../apps/runtime-service/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { createFileSecretStore } from '../../packages/credentials/dist/index.js';

const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'one' },
  principalId: 'owner',
  requestId: 'test',
};
const question = (id) => ({
  id,
  request_id: id,
  target: { type: 'main_session', id: 'main' },
  instructions: 'Route this event.',
});
const input = { state: 'Synthetic event', questions: ['a', 'b', 'c'].map(question) };
const invocation = { request: context, sessionId: 'main', batchId: 'test' };
async function mock(t) {
  const requests = [];
  let response;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const body = JSON.parse(raw);
    requests.push({ raw, body, authorization: req.headers.authorization });
    res.writeHead(response?.status ?? 200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        response?.body ?? {
          answers: body.questions.map((q, i) => ({
            type: 'choice',
            name: q.name,
            choice: q.choices.length === 2 ? 'record' : ['do', 'wait', 'record'][i % 3],
          })),
        },
      ),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  return {
    endpoint: `http://127.0.0.1:${server.address().port}/v1/decisions`,
    requests,
    reply: (value) => {
      response = value;
    },
  };
}

test('Decision settings preserve existing configuration, isolate PA credentials, reject stale edits and change provider on next call', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-decisions-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const m = await mock(t);
  const secretFile = join(root, 'auth/decision.json');
  const options = {
    storage,
    secrets: createFileSecretStore(secretFile),
    installed: await installedPlugins(),
  };
  let settings = createDecisionModelSettings(options);
  assert.equal(await settings.enabled(context), false);
  assert.equal((await settings.api.get(context)).processing.mode, 'main');
  const oldUser = { ...context, scope: { ...context.scope, agentId: 'old-user' } };
  await storage.transaction(oldUser, (tx) =>
    tx.put('decision-model-settings', {
      id: oldUser.principalId,
      expectedRevision: null,
      value: {
        enabled: false,
        provider: 'openai-decisions',
        model: 'gpt-6-luna',
        endpoint: m.endpoint,
      },
    }),
  );
  assert.equal((await settings.api.get(oldUser)).processing.mode, 'collect');
  const draft = {
    expectedRevision: null,
    enabled: true,
    provider: 'openai-decisions',
    endpoint: m.endpoint,
    model: 'gpt-6-luna',
    apiKey: 'private-first',
  };
  assert.deepEqual(await settings.api.test(context, draft), { ok: true });
  assert.equal((await settings.api.get(context)).revision, null);
  const saved = await settings.api.save(context, draft);
  assert.ok(saved.hasApiKey);
  assert.ok(!JSON.stringify(saved).includes('private-first'));
  assert.deepEqual(await (await settings.resolveProvider(context)).evaluate(input, invocation), {
    a: 'do',
    b: 'wait',
    c: 'record',
  });
  assert.equal(m.requests.at(-1).authorization, 'Bearer private-first');
  await assert.rejects(settings.api.save(context, draft), (e) => e.code === 'conflict');
  const other = { ...context, scope: { ...context.scope, agentId: 'two' } };
  assert.equal((await settings.api.get(other)).hasApiKey, false);
  assert.equal(await settings.enabled(other), false);
  const { apiKey, ...edit } = draft;
  await assert.rejects(
    settings.api.save(context, {
      ...edit,
      expectedRevision: saved.revision,
      endpoint: m.endpoint + '/other',
    }),
    (e) => e.code === 'invalid_request',
  );
  const second = await settings.api.save(context, {
    ...draft,
    expectedRevision: saved.revision,
    apiKey: 'private-second',
  });
  settings = createDecisionModelSettings(options);
  await (await settings.resolveProvider(context)).evaluate(input, invocation);
  assert.equal(m.requests.at(-1).authorization, 'Bearer private-second');
  const disabled = await settings.api.save(context, {
    ...edit,
    enabled: false,
    expectedRevision: second.revision,
  });
  assert.equal(await settings.enabled(context), false);
  assert.equal(disabled.hasApiKey, true);
  const raw = await readFile(secretFile, 'utf8');
  assert.ok(!raw.includes('private-first'));
  const legacy = createDecisionModelSettings({
    ...options,
    defaults: {
      enabled: true,
      provider: 'openai-decisions',
      endpoint: m.endpoint,
      model: 'gpt-6-luna',
      token: 'legacy-private',
    },
    fallback: createOpenAiDecisionProvider({ endpoint: m.endpoint, token: 'legacy-private' }),
  });
  assert.equal((await legacy.api.get(other)).hasApiKey, true);
  await legacy.api.save(other, edit);
  await (await legacy.resolveProvider(other)).evaluate(input, { ...invocation, request: other });
  assert.equal(m.requests.at(-1).authorization, 'Bearer legacy-private');
});

test('Ollama discovers installed models and keeps the selected model when a candidate fails its probe', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-ollama-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const paths = [];
  const server = createServer(async (req, res) => {
    paths.push(req.url);
    if (req.headers.authorization) {
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/proxy/api/tags') {
      res.end(JSON.stringify({ models: [{ name: 'decision' }, { name: 'chat' }] }));
      return;
    }
    if (req.url !== '/proxy/v1/systemone') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.model === 'chat') {
      res.writeHead(400).end('{}');
      return;
    }
    res.end(
      JSON.stringify({
        answers: Object.fromEntries(
          Object.keys(body.questions).map((id) => [id, { type: 'choice', choice: 'record' }]),
        ),
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/proxy/';
  const { api, resolveProvider } = createDecisionModelSettings({
    storage,
    secrets: createFileSecretStore(join(root, 'secret')),
    installed: await installedPlugins(),
  });
  assert.deepEqual(await api.ollamaModels(context, endpoint), ['decision', 'chat']);
  const draft = {
    enabled: true,
    provider: 'ollama',
    endpoint,
    model: 'decision',
    expectedRevision: null,
  };
  const saved = await api.save(context, draft);
  assert.equal(saved.hasApiKey, false);
  await assert.rejects(
    api.save(context, { ...draft, expectedRevision: saved.revision, model: 'chat' }),
  );
  assert.deepEqual(await api.get(context), saved);
  assert.deepEqual(await (await resolveProvider(context)).evaluate(input, invocation), {
    a: 'record',
    b: 'record',
    c: 'record',
  });
  assert.deepEqual(paths, ['/proxy/api/tags', ...Array(3).fill('/proxy/v1/systemone')]);
});
