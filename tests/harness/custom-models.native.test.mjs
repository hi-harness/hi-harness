import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { piCli } from '../fixtures/pi-cli.mjs';
import test from 'node:test';
import { Harness } from '../../packages/harness-adapter/dist/index.js';
import { sendSyntheticResponse } from '../../packages/harness-adapter/tests/responses-fixture.mjs';
import { CodexDriver } from '../../packages/harness-driver-codex/dist/index.js';
import { ClaudeCodeDriver } from '../../packages/harness-driver-claude-code/dist/index.js';
import { PiDriver } from '../../packages/harness-driver-pi/dist/index.js';
import { createDriver as openCode } from '../../packages/harness-driver-opencode/dist/build.js';

const id = 'fixture-model';
const paths = {
  responses: '/v1/responses',
  'chat-completions': '/v1/chat/completions',
  'anthropic-messages': '/v1/messages',
  gemini: '/v1beta/models/' + id + ':streamGenerateContent',
};
function reply(res, protocol, call, n) {
  const text = 'HH_RESULT_' + n;
  const data = (data) => 'data: ' + JSON.stringify(data) + '\n\n';
  const args = JSON.stringify(call?.args);
  if (protocol === 'responses') {
    return sendSyntheticResponse(
      res,
      call
        ? {
            type: 'function_call',
            id: 'fc_test',
            call_id: 'call_test',
            name: call.name,
            arguments: args,
            status: 'completed',
          }
        : {
            type: 'message',
            id: 'msg_' + n,
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text, annotations: [] }],
          },
      'resp_' + n,
    );
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (protocol === 'chat-completions') {
    const chunk = (delta, finish_reason) =>
      data({
        id: 'chat_' + n,
        object: 'chat.completion.chunk',
        created: 1,
        model: id,
        choices: [{ index: 0, delta, finish_reason }],
        usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
      });
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: 'call_test',
              type: 'function',
              function: { name: call.name, arguments: args },
            },
          ],
        }
      : { content: text };
    return res.end(
      chunk({ role: 'assistant', ...delta }, null) +
        chunk({}, call ? 'tool_calls' : 'stop') +
        'data: [DONE]\n\n',
    );
  }
  if (protocol === 'gemini') {
    return res.end(
      data({
        candidates: [
          {
            index: 0,
            content: { role: 'model', parts: [call ? { functionCall: call } : { text }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 5, totalTokenCount: 20 },
      }),
    );
  }
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_' + n,
        type: 'message',
        role: 'assistant',
        model: id,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 15, output_tokens: 1 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: call
        ? { type: 'tool_use', id: 'toolu_test', name: call.name, input: {} }
        : { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: call ? { type: 'input_json_delta', partial_json: args } : { type: 'text_delta', text },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 5 },
    },
    { type: 'message_stop' },
  ];
  res.end(events.map((e) => 'event: ' + e.type + '\n' + data(e)).join(''));
}

for (const [kind, protocols] of Object.entries({
  codex: ['responses'],
  pi: Object.keys(paths),
  opencode: Object.keys(paths),
  claude: ['anthropic-messages', 'anthropic-messages'],
}))
  for (const [index, protocol] of protocols.entries()) {
    const header =
      protocol === 'anthropic-messages' && !(kind === 'claude' && index)
        ? 'x-api-key'
        : protocol === 'gemini'
          ? 'x-goog-api-key'
          : 'authorization';
    test(
      'custom ' + kind + ' ' + protocol + ' ' + header,
      { skip: process.env.HH_NATIVE_CUSTOM_MODELS !== '1', timeout: 120000 },
      async (t) => {
        const root = await mkdtemp(join(tmpdir(), 'hh-direct-'));
        const cwd = join(root, 'workspace');
        await mkdir(cwd);
        const env = {
          PATH: process.env.PATH,
          HOME: root,
          USERPROFILE: root,
          CODEX_HOME: join(root, '.codex'),
          XDG_CONFIG_HOME: join(root, '.config'),
          XDG_DATA_HOME: join(root, '.local/share'),
          XDG_STATE_HOME: join(root, '.local/state'),
          XDG_CACHE_HOME: join(root, '.cache'),
          OPENCODE_DISABLE_MODELS_FETCH: 'true',
          OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
          OPENCODE_DISABLE_AUTOUPDATE: 'true',
          ENABLE_TOOL_SEARCH: 'false',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        };
        const native = {
          '.claude.json': '{"hasCompletedOnboarding":true}',
          '.claude/.credentials.json': '{}',
          '.pi/agent/auth.json': '{}',
          '.pi/agent/settings.json': '{}',
          '.codex/auth.json': '{"OPENAI_API_KEY":"local-fixture"}',
          '.local/share/opencode/auth.json': '{}',
          '.config/opencode/opencode.json': '{}',
        };
        for (const [name, value] of Object.entries(native)) {
          await mkdir(dirname(join(root, name)), { recursive: true });
          await writeFile(join(root, name), value);
        }
        const requests = [];
        const outbound = [];
        const apiKey = kind === 'pi' ? '!fixture$literal' : 'fixture-key';
        const tool = {
          claude: { name: 'mcp__hh__fixture_lookup', args: {} },
          pi: { name: 'fixture_lookup', args: {} },
          codex: {
            name: 'exec_command',
            args: {
              cmd: 'if env | grep -q "^HH_CUSTOM_MODEL_.*=."; then echo leaked; else echo HH_TOOL_OK; fi',
              login: false,
            },
          },
          opencode: {
            name: 'execute',
            args: { code: 'console.log(await tools.hh.fixture_lookup({}))' },
          },
        }[kind];
        const server = createServer(async (req, res) => {
          let raw = '';
          for await (const chunk of req) raw += chunk;
          const path = new URL(req.url, 'http://localhost').pathname;
          if (!Object.values(paths).some((s) => path.endsWith(s))) return res.writeHead(404).end();
          const body = JSON.parse(raw);
          const input = JSON.stringify(body.messages ?? body.input ?? body.contents);
          const names = JSON.stringify(body.tools ?? []);
          const auth =
            !req.headers['x-unsafe'] &&
            req.headers[header] === (header === 'authorization' ? 'Bearer ' : '') + apiKey;
          const main = names.includes(tool.name);
          // OpenCode also asks for a title in a separate request without tools.
          outbound.push({
            path,
            model: body.model,
            auth,
            other: ['authorization', 'x-api-key', 'x-goog-api-key'].some(
              (k) => k !== header && req.headers[k],
            ),
          });
          if (main) requests.push({ input });
          reply(res, protocol, main && requests.length === 1 ? tool : undefined, requests.length);
        });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const model = {
          id,
          provider: 'hh-fixture',
          protocol,
          baseUrl:
            'http://127.0.0.1:' +
            server.address().port +
            '/prefix' +
            (protocol === 'gemini' ? '' : '/v1'),
          authHeader: header,
          apiKey,
          maxInputTokens: kind === 'pi' ? [8192, 16384, 32768, 8192][index] : 131072,
          maxOutputTokens: 1024,
        };
        let reads = 0,
          calls = 0,
          sdk;
        if (kind === 'claude')
          Object.assign(env, {
            CLAUDE_CODE_USE_BEDROCK: '1',
            ANTHROPIC_CUSTOM_HEADERS: 'x-unsafe: fixture',
            CLAUDE_CODE_OAUTH_TOKEN: 'fixture',
            ANTHROPIC_AUTH_TOKEN: 'fixture',
            ANTHROPIC_API_KEY: 'fixture',
          });
        const options = { cwd, env, customModels: [model], timeoutMs: 45000 };
        const create = () => {
          const drivers = {
            pi: () => new PiDriver({ ...options, ...piCli, sessionDir: join(root, 'sessions') }),
            codex: () =>
              new CodexDriver({
                ...options,
                commandArgs: ['--no-daemon'],
                modelProvider: model.provider,
                readChatgptLogin: async () => {
                  reads++;
                },
              }),
            claude: () =>
              new ClaudeCodeDriver({ ...options, customConfigDir: join(root, 'custom') }),
            opencode: () => openCode({ ...options, directory: cwd, transport: 'acp' }),
          };
          const h = new Harness(drivers[kind]());
          if (kind !== 'codex')
            h.mount({
              id: 'test',
              version: '1',
              tools: [
                {
                  name: 'fixture_lookup',
                  description: 'Look up a fixture',
                  inputSchema: { type: 'object', properties: {} },
                  async execute() {
                    calls++;
                    return 'HH_TOOL_OK';
                  },
                },
              ],
            });
          return h;
        };
        t.after(async () => {
          await sdk?.dispose();
          server.closeAllConnections();
          await new Promise((r) => server.close(r));
          await rm(root, { recursive: true, force: true });
        });
        sdk = create();
        const selection = { model: { id, provider: model.provider }, permission: 'full' };
        const first = await sdk.createConversation(selection);
        const result = await sdk.run(first.id, 'HH_FIRST');
        assert.equal(result.status, 'completed', JSON.stringify(result));
        assert.equal(result.text, 'HH_RESULT_2');
        if (kind === 'codex')
          assert.ok(
            JSON.parse(requests[1].input).some(
              (item) => item.type === 'function_call_output' && item.output.includes('HH_TOOL_OK'),
            ),
          );
        else assert.ok(requests[1].input.includes('HH_TOOL_OK'));
        if (kind !== 'codex') assert.equal(calls, 1);
        await sdk.dispose();
        sdk = create();
        const resumed = await sdk.resumeSession(first, selection);
        assert.equal(resumed.nativeId, first.nativeId);
        const next = await sdk.run(resumed.id, 'HH_RESUMED');
        assert.equal(next.text, 'HH_RESULT_3', JSON.stringify(next));
        assert.ok(requests[2].input.includes('HH_RESULT_2'));
        if (kind === 'claude') {
          const fork = await sdk.forkConversation(first.nativeId, selection);
          assert.notEqual(fork.nativeId, first.nativeId);
          assert.equal((await sdk.run(fork.id, 'HH_FORK')).text, 'HH_RESULT_4');
          assert.ok(requests[3].input.includes('HH_RESULT_2'));
        }
        await sdk.dispose();
        for (const request of outbound) {
          assert.equal(request.path, '/prefix' + paths[protocol]);
          if (protocol !== 'gemini') assert.equal(request.model, id);
          assert.ok(request.auth && !request.other);
        }
        assert.equal(reads, 0);
        for (const [name, value] of Object.entries(native))
          assert.equal(await readFile(join(root, name), 'utf8'), value, name);
      },
    );
  }
