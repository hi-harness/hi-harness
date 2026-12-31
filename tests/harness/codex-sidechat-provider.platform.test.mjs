import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHarnessRuntime } from '@hi-harness/execution';
import { withMemoryRead } from '../../apps/runtime-service/dist/bootstrap/memory/memory-read.js';
import { createMemoryModifyTools } from '../../apps/runtime-service/dist/bootstrap/memory/memory-modify.js';
import { createToolExtension } from '../../packages/runtime/dist/index.js';
import {
  artifactToolDefinition,
  createConfigVariableTool,
  runtimeEnvironmentToolDefinitions,
} from '../../packages/tools/dist/index.js';
import { createHarness } from '../../packages/harness-adapter/tests/driver-fixture.mjs';
import { sendSyntheticResponse } from '../../packages/harness-adapter/tests/responses-fixture.mjs';

// The native thread persists the exact pre-upgrade memory_search_local wording.
const savedSearchDescription =
  'Search the current user’s account-shared local memory library in a direct main chat, sidechat, or active Goal. Results include the exact memoryId, revision and readPath for memory_modify and memory_get (in an active Goal, pass recordId and recordRevision to memory_modify when present). Supply currentSource when the distribution requires source verification. Results are candidate excerpts, with source identifiers and exact offsets. Generated memories also list their original evidence: where to reopen a captured chat or event, and userText when the user said it to the PA directly. A candidate marked publishable: false changed after recall and is only a lead. Verify related source records before treating a candidate as a current fact or using it in an insight.';

async function sidechatCatalog() {
  const memory = withMemoryRead({ list: async () => [] }, () => undefined);
  const modify = createMemoryModifyTools({ service: () => undefined });
  return [
    ...(await createConfigVariableTool({}).list()),
    ...runtimeEnvironmentToolDefinitions,
    artifactToolDefinition,
    ...(await memory.list({}, 'native', 'registered')),
    ...(await modify.list({}, 'native', 'registered')),
  ];
}

test(
  'native Codex resumes and forks a pre-upgrade sidechat with the full built-in tool catalog',
  { skip: process.env.HH_NATIVE_CODEX !== '1', timeout: 90000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-sidechat-provider-'));
    const requests = [];
    const server = createServer(async (req, res) => {
      if (!req.url.endsWith('/responses')) return res.writeHead(200).end('{}');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
      sendSyntheticResponse(
        res,
        {
          type: 'message',
          id: 'message-' + requests.length,
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'fixture reply', annotations: [] }],
        },
        'response-' + requests.length,
      );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const provider = (id) =>
      `[model_providers.${id}]\nname="${id}"\nbase_url="http://127.0.0.1:${server.address().port}/${id}"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n`;
    await writeFile(
      join(root, 'config.toml'),
      `model="shared-model"\nmodel_provider="first"\n${provider('first')}${provider('second')}`,
    );
    const connect = () =>
      createHarness('codex', {
        cwd: root,
        env: { ...process.env, CODEX_HOME: root },
        commandArgs: ['--no-daemon'],
        preserveNativeSession: true,
      });
    let harness = connect();
    t.after(async () => {
      try {
        await harness.dispose();
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await rm(root, { recursive: true, force: true });
      }
    });
    const tools = await sidechatCatalog();
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        'manage_config_variable',
        'runtime_environment_info',
        'present_artifacts',
        'memory_get',
        'memory_search_local',
        'memory_modify',
      ],
    );
    const mount = (catalog) => {
      const extension = createToolExtension(
        { version: '1', systemPrompt: '', tools: catalog },
        async () => assert.fail('unexpected tool call'),
      );
      harness.mount(extension);
      return extension;
    };
    mount(
      tools.map((tool) =>
        tool.name === 'memory_search_local'
          ? { ...tool, description: savedSearchDescription }
          : tool,
      ),
    );
    const source = await harness.createConversation();
    const marker = 'synthetic original message';
    assert.equal((await harness.run(source.id, marker)).status, 'completed');
    const original = await harness.readConversation(source.nativeId);
    await harness.dispose();
    harness = connect();
    await t.waitFor(async () => {
      assert.deepEqual((await harness.readConversation(source.nativeId)).model, {
        id: 'shared-model',
        provider: 'first',
      });
    });
    // A real schema mismatch must still block both operations.
    const incompatible = mount(
      tools.map((tool) =>
        tool.name === 'memory_search_local'
          ? {
              ...tool,
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            }
          : tool,
      ),
    );
    const { actions } = await harness.describeActions({ nativeSessionId: source.nativeId });
    assert.equal(actions.continueConversation.available, false);
    assert.equal(actions.forkConversation.available, false);
    harness.unmount(incompatible.id);
    const extension = mount(tools);
    const scope = { tenantId: 'test', accountId: 'test', agentId: 'test' };
    const { adapter } = await createHarnessRuntime({
      harness,
      context: { scope },
      profile: { kind: 'codex' },
      nativeSession: true,
      extension,
      product: {},
      activeToolNames: async () => tools.map((tool) => tool.name),
      bindSession() {},
    });
    const resume = (nativeSessionId, providerId, nativeHistoryRootId) =>
      adapter.createSession({
        sessionBindingId: 'sidechat',
        purpose: 'sidechat',
        sidechatOrigin: 'hh',
        context: {
          scope,
          owner: { kind: 'conversation', conversationId: 'sidechat' },
          runtime: { model: { id: 'shared-model', provider: providerId } },
        },
        tools: [],
        nativeSessionId,
        nativeSessionVersion: nativeSessionId,
        ...(nativeHistoryRootId ? { nativeHistoryRootId } : {}),
      });
    const sameThread = await resume(source.nativeId, 'first');
    assert.equal(sameThread.nativeSessionId, source.nativeId);
    await adapter.closeSession(sameThread);
    for (const historyRoot of [undefined, source.nativeId]) {
      const fork = await resume(source.nativeId, 'second', historyRoot);
      assert.notEqual(fork.nativeSessionId, source.nativeId);
      const count = requests.length;
      assert.equal(
        (await harness.run(fork.runtimeSessionId, 'synthetic next turn')).status,
        'completed',
      );
      assert.equal(requests.length, count + 1);
      assert.equal(requests.at(-1).path, '/second/responses');
      assert.ok(JSON.stringify(requests.at(-1).body.input).includes(marker));
      assert.deepEqual(
        (await harness.readConversation(source.nativeId)).messages,
        original.messages,
      );
      await adapter.closeSession(fork);
      const same = await resume(fork.nativeSessionId, 'second', historyRoot);
      assert.equal(same.nativeSessionId, fork.nativeSessionId);
      await adapter.closeSession(same);
    }
    assert.deepEqual(
      requests.map(({ path }) => path),
      ['/first/responses', '/second/responses', '/second/responses'],
    );
  },
);
