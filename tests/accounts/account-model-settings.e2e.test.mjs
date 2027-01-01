import { createServer } from 'node:http';
import { selectRuntimeModel } from '@hi-harness/contracts/model';
import { sendSyntheticResponse } from '../../packages/harness-adapter/tests/responses-fixture.mjs';
import { piInstallations } from '../fixtures/pi-cli.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  readConfig,
  startIngestionService,
  startRuntimeService,
} from '../../apps/runtime-service/dist/index.js';
import { createChatClient, createGatewayClient } from '../../packages/client-sdk/dist/index.js';

test('a saved custom model reappears only in its owner’s settings after restarting hi harness', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-account-model-'));
  const accounts = ['alice', 'bob'].map((accountId) => ({
    accountId,
    tenantId: 'default',
    token: randomUUID(),
  }));
  const config = readConfig(
    {},
    { version: 1, storage: { dataRoot: root }, gateway: { port: 0 }, accounts },
  );
  let service;
  t.after(async () => {
    await service?.stop();
    await rm(root, { recursive: true, force: true });
  });
  service = await startRuntimeService(config);
  const client = ({ token }, agentId) =>
    createGatewayClient({ baseUrl: service.url, token, agentId });
  const chat = (account, agentId) =>
    createChatClient({
      request: (path, method, body) => client(account, agentId).request(method, path, body),
    });
  const id = randomUUID();
  const route = '/v1/model-configurations';
  const apiKey = 'synthetic-model-credential';
  await chat(accounts[0]).saveModelProvider({
    id,
    expectedRevision: null,
    name: 'Team assistant',
    model: 'my-model',
    protocol: 'responses',
    baseUrl: 'https://model.example.test/v1',
    apiKey,
    maxOutputTokens: 4096,
  });
  const model = { configurationId: id, model: 'my-model' };
  assert.deepEqual(await chat(accounts[0]).sidechatTitleSettings(), { model: null });
  assert.deepEqual(await chat(accounts[0]).saveSidechatTitleSettings({ model }), { model });
  await service.stop();
  service = await startRuntimeService(config);
  const listing = await client(accounts[0]).request('GET', route);
  assert.deepEqual(
    listing.map(({ id, name, hasApiKey, maxOutputTokens }) => ({
      id,
      name,
      hasApiKey,
      maxOutputTokens,
    })),
    [{ id, name: 'Team assistant', hasApiKey: true, maxOutputTokens: 4096 }],
  );
  assert.ok(!JSON.stringify(listing).includes(apiKey));
  assert.deepEqual(await client(accounts[1]).request('GET', route), []);
  assert.deepEqual(await chat(accounts[0]).sidechatTitleSettings(), { model });
  assert.deepEqual(await chat(accounts[1]).sidechatTitleSettings(), { model: null });
  const agent = await chat(accounts[0]).createAgent('Another assistant', 'other');
  assert.deepEqual(await chat(accounts[0], agent.agentId).sidechatTitleSettings(), { model: null });
  await assert.rejects(chat(accounts[1]).saveSidechatTitleSettings({ model }), { status: 400 });
  for (const invalid of [{}, { model: { ...model, model: 'other' } }, { model, accountId: 'bob' }])
    await assert.rejects(chat(accounts[0]).saveSidechatTitleSettings(invalid), { status: 400 });
  await client(accounts[0]).request('POST', route + '/' + id + '/delete', {
    expectedRevision: listing[0].revision,
  });
  assert.deepEqual(await chat(accounts[0]).sidechatTitleSettings(), { model: null });
  await assert.rejects(chat(accounts[0]).saveSidechatTitleSettings({ model }), { status: 400 });
});

test('standalone service offers only available account models and accepts the same title setting via the SDK', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-standalone-title-model-'));
  const token = randomUUID();
  const accountModel = { model: 'light', accountProviderId: 'fixture' };
  const service = await startIngestionService({
    dataDirectory: root,
    token,
    context: {
      scope: { tenantId: 'default', accountId: 'account', agentId: 'assistant' },
      principalId: 'owner',
      requestId: 'fixture',
      traceId: 'fixture',
    },
    gateway: { host: '127.0.0.1', port: 0 },
    channels: [],
    accountModelProviders: [
      {
        id: 'fixture',
        name: 'Shared inference',
        inferenceProtocol: 'responses',
        async models() {
          return [
            { id: 'light', name: 'Light' },
            { id: 'retired', available: false },
          ];
        },
      },
    ],
  });
  t.after(async () => {
    await service.stop();
    await rm(root, { recursive: true, force: true });
  });
  const gateway = createGatewayClient({ baseUrl: service.url, token });
  const chat = createChatClient({
    request: (path, method, body) => gateway.request(method, path, body),
  });
  assert.deepEqual(
    (await chat.outputReviewModels()).options.map((item) => item.selection),
    [accountModel],
  );
  assert.deepEqual(await chat.saveSidechatTitleSettings({ model: accountModel }), {
    model: accountModel,
  });
  assert.deepEqual(await chat.sidechatTitleSettings(), { model: accountModel });
  await assert.rejects(
    chat.saveSidechatTitleSettings({ model: { ...accountModel, model: 'retired' } }),
    { status: 400 },
  );
  const unauthorized = await fetch(service.url + '/v1/sidechat-title/settings');
  assert.equal(unauthorized.status, 401);
});

test(
  'deleting a configuration switches only its owner and the next Pi turn uses the replacement',
  { timeout: 60000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-account-fallback-'));
    const models = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      models.push(body.model);
      const delivered = body.input.some((item) => item.type === 'function_call_output');
      sendSyntheticResponse(
        res,
        delivered
          ? {
              type: 'message',
              id: 'msg_fixture',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'Done.', annotations: [] }],
            }
          : {
              type: 'function_call',
              id: 'fc_reply',
              name: 'request_output',
              call_id: 'reply',
              arguments: JSON.stringify({
                reason: 'direct_reply',
                content: { type: 'text', text: 'Ready.' },
              }),
            },
        'resp_' + models.length,
      );
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    let service;
    t.after(async () => {
      await service?.stop();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const runtimeConfigPath = join(root, 'runtime.json');
    await writeFile(
      runtimeConfigPath,
      JSON.stringify({ profiles: [{ kind: 'pi', profileId: 'pi', cwd: root }] }),
    );
    const accounts = ['alice', 'bob'].map((accountId) => ({
      tenantId: 'test',
      accountId,
      token: randomUUID(),
    }));
    service = await startRuntimeService(
      readConfig(
        {},
        {
          version: 1,
          logLevel: 'silent',
          storage: { dataRoot: root },
          gateway: { port: 0 },
          agent: { config: { workspaceRoot: join(root, 'workspaces') } },
          accounts,
          runtimeConfigPath,
        },
      ),
      {
        harnessInstallations: piInstallations,
        accountModelProviders: [
          {
            id: 'backup',
            name: 'Backup',
            runtimes: { pi: ['responses'] },
            async models() {
              return [{ id: 'replacement', name: 'Replacement', source: 'custom' }];
            },
            forward(_ctx, { body, signal }) {
              return fetch('http://127.0.0.1:' + server.address().port, {
                method: 'POST',
                body: JSON.stringify(body),
                signal,
              });
            },
          },
        ],
      },
    );
    const configurationId = randomUUID();
    const setup = async (account) => {
      const gateway = createGatewayClient({ baseUrl: service.url, token: account.token });
      const chat = createChatClient({
        request: (path, method = 'GET', body) => gateway.request(method, path, body),
      });
      const saved = await chat.saveModelConfiguration({
        id: configurationId,
        name: 'First',
        model: 'first',
        expectedRevision: null,
        protocol: 'responses',
        baseUrl: 'https://model.example.test/v1',
        apiKey: 'fixture',
      });
      const id = (await chat.main('pi')).conversationId;
      const model = (await chat.models('pi')).find((item) => item.configurationId === saved.id);
      await chat.selectRuntime(id, {
        profileId: 'pi',
        model: selectRuntimeModel(model),
        permission: 'ask',
      });
      return { chat, id, saved };
    };
    const alice = await setup(accounts[0]);
    const bob = await setup(accounts[1]);
    await alice.chat.deleteModelConfiguration(alice.saved.id, alice.saved.revision);
    assert.equal((await alice.chat.get(alice.id)).model.accountProviderId, 'backup');
    assert.equal((await bob.chat.get(bob.id)).model.configurationId, bob.saved.id);
    await alice.chat.send(alice.id, 'Say ready.', randomUUID());
    await t.waitFor(
      async () => assert.equal((await alice.chat.get(alice.id)).status, 'succeeded'),
      { timeout: 20000, interval: 100 },
    );
    assert.deepEqual(models, ['replacement', 'replacement']);
  },
);
