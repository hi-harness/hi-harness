import { waitOpenClaw } from './openclaw-fixture.mjs';
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { sendSyntheticResponse } from './responses-fixture.mjs';

const moduleURL =
  process.env.HH_ADAPTER_MODULE ?? new URL('./driver-fixture.mjs', import.meta.url).href;
const { Harness, OpenCodeDriver, OpenClawDriver } = await import(moduleURL);
let artifacts;
const evidenceRoot = process.env.HH_EVIDENCE_DIR ? resolve(process.env.HH_EVIDENCE_DIR) : undefined;
const retained = [];
let evidenceFailed = false;
async function shutdownEvidence() {
  for (const entry of retained) {
    if (entry.service) await stop(entry.service.child);
    entry.model.server.closeAllConnections();
    await new Promise((r) => entry.model.server.close(r));
  }
  process.exit(evidenceFailed ? 1 : 0);
}
if (evidenceRoot) {
  process.once('SIGINT', shutdownEvidence);
  process.once('SIGTERM', shutdownEvidence);
}
before(async () => {
  if (!['CODEX', 'OPENCODE', 'OPENCLAW'].some((name) => process.env['HH_NATIVE_' + name] === '1'))
    return;
  if (evidenceRoot) await mkdir(evidenceRoot, { recursive: true });
  artifacts = await mkdtemp((evidenceRoot ?? tmpdir()) + '/hh-native-built-shells-');
  await promisify(execFile)(process.execPath, [
    fileURLToPath(
      new URL(process.env.HH_ADAPTER_EXAMPLES_BUILD ?? '../examples/build.mjs', import.meta.url),
    ),
    artifacts,
  ]);
});
after(async () => {
  if (artifacts && !evidenceRoot) await rm(artifacts, { recursive: true, force: true });
});

function receipt(value) {
  if (typeof value === 'string') {
    try {
      return receipt(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== 'object') return;
  if (value.marker) {
    assert.equal(value.id, 'demo');
    assert.equal(value.status, 'demo');
    assert.equal(value.title, 'Verify Harness SDK integration');
    assert.match(value.marker, /^[a-f0-9-]{36}$/);
    return value.marker;
  }
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    const marker = receipt(child);
    if (marker) return marker;
  }
}
function fixture() {
  const requests = [],
    errors = [];
  let marker,
    sequence = 0,
    searches = 0,
    calls = 0,
    expectedCalls = 1,
    rejectContributions = false;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const bytes of req) chunks.push(bytes);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);
      const responses = Array.isArray(body.input);
      const candidates = responses
        ? [
            ...(body.tools ?? []),
            ...body.input
              .filter((i) => i.type === 'tool_search_output')
              .flatMap((i) => i.tools ?? []),
          ]
        : [];
      const namespace = candidates.find(
        (t) => t.type === 'namespace' && t.tools?.some((c) => c.name === 'read_goal'),
      );
      const tool = responses
        ? (namespace?.tools.find((c) => c.name === 'read_goal') ??
          candidates.find((t) => t.type === 'function' && t.name?.endsWith('read_goal')))
        : body.tools?.find((t) => t.function?.name === 'read_goal')?.function;
      if (rejectContributions) {
        assert.equal(tool, undefined, 'changed plugin exposes no SDK tool');
        const instructions = (responses ? body.input : body.messages).filter((i) =>
          ['system', 'developer'].includes(i.role),
        );
        assert.ok(
          !JSON.stringify(instructions).includes('For the synthetic demo goal'),
          'changed plugin supplies no SDK instructions',
        );
      }
      const output = responses
        ? body.input.findLast((i) => i.type === 'function_call_output')
        : body.messages?.findLast((m) => m.role === 'tool');
      if (output) {
        const actual = receipt(responses ? output.output : output.content);
        assert.ok(actual, 'model receives the unmodified native tool receipt');
        marker = actual;
      }
      if (tool) {
        assert.deepEqual(tool.parameters.required, ['goalId']);
        assert.deepEqual(
          tool.parameters.properties.goalId.enum ?? [tool.parameters.properties.goalId.const],
          ['demo'],
        );
        const instructions = (responses ? body.input : body.messages).filter((i) =>
          ['system', 'developer'].includes(i.role),
        );
        assert.equal(
          JSON.stringify(instructions).split('For the synthetic demo goal').length - 1,
          1,
          'native instruction scope and count',
        );
      }
      const n = ++sequence;
      assert.ok(n < 20, 'bounded synthetic model loop');
      if (responses) {
        if (!tool) {
          assert.ok(
            body.tools?.some((t) => t.type === 'tool_search'),
            'native discovery is available',
          );
          assert.ok(++searches < 4);
          sendSyntheticResponse(
            res,
            {
              type: 'tool_search_call',
              id: 'search_' + n,
              call_id: 'search_' + n,
              execution: 'client',
              arguments: { query: 'harness_example read_goal synthetic goal', limit: 5 },
            },
            'response_' + n,
          );
          return;
        }
        if (!output) calls++;
        sendSyntheticResponse(
          res,
          output
            ? {
                type: 'message',
                id: 'msg_' + n,
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: marker, annotations: [] }],
              }
            : {
                type: 'function_call',
                id: 'fc_' + n,
                call_id: 'built_call_' + n,
                name: tool.name,
                ...(namespace ? { namespace: namespace.name } : {}),
                arguments: '{"goalId":"demo"}',
                status: 'completed',
              },
          'response_' + n,
        );
      } else {
        const call = !!tool && !output;
        if (call) calls++;
        const message = call
          ? {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  index: 0,
                  id: 'built_call_' + n,
                  type: 'function',
                  function: { name: 'read_goal', arguments: '{"goalId":"demo"}' },
                },
              ],
            }
          : { role: 'assistant', content: tool ? marker : 'Synthetic title' };
        const base = {
          id: 'built_completion_' + n,
          object: 'chat.completion.chunk',
          created: 1,
          model: 'fixture',
        };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          'data: ' +
            JSON.stringify({
              ...base,
              choices: [{ index: 0, delta: message, finish_reason: null }],
            }) +
            '\n\n',
        );
        res.write(
          'data: ' +
            JSON.stringify({
              ...base,
              choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
              usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
            }) +
            '\n\n',
        );
        res.end('data: [DONE]\n\n');
      }
    } catch (error) {
      errors.push(String(error));
      res.writeHead(500);
      res.end(JSON.stringify({ error: { message: 'Synthetic fixture assertion failed' } }));
    }
  });
  return {
    server,
    errors,
    get requestCount() {
      return requests.length;
    },
    rejectContributions() {
      rejectContributions = true;
    },
    allowNewSession() {
      rejectContributions = false;
      expectedCalls = 2;
    },
    get marker() {
      return marker;
    },
    verify() {
      assert.deepEqual(errors, []);
      assert.equal(
        calls,
        expectedCalls,
        'resume and refused configuration never repeat the business tool',
      );
      assert.ok(marker);
      assert.ok(
        !JSON.stringify(requests[0]).includes(marker),
        'receipt was not provided in the input',
      );
    },
  };
}
function start(command, args, cwd, env) {
  const child = spawn(command, args, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (bytes) => {
    logs = (logs + bytes).slice(-65536);
  });
  child.stderr.on('data', (bytes) => {
    logs = (logs + bytes).slice(-65536);
  });
  return {
    child,
    restart: () => start(command, args, cwd, env),
    get logs() {
      return logs;
    },
  };
}
async function stop(child) {
  try {
    if (process.platform === 'win32') child.kill();
    else process.kill(-child.pid, 'SIGTERM');
  } catch (e) {
    if (e.code !== 'ESRCH') throw e;
  }
  await new Promise((r) => setTimeout(r, 300));
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
  } catch (e) {
    if (e.code !== 'ESRCH') throw e;
  }
}
async function ready(service, pattern, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = service.logs.match(pattern);
    if (match) return match;
    if (service.child.exitCode !== null) throw new Error('Native startup failed: ' + service.logs);
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Native startup deadline: ' + service.logs);
}
async function upgrade(entry) {
  const source = await readFile(entry, 'utf8');
  const pattern = /id: ["']harness-adapter-example["'],\s+version: ["']1["']/;
  assert.match(source, pattern, 'consumer extension is the only version being changed');
  await writeFile(entry, source.replace(pattern, 'id: "harness-adapter-example", version: "2"'));
}

function hooks(logs, id, names = ['session.after', 'run.after', 'tool.before', 'tool.after']) {
  const records = [...logs.matchAll(/\{"origin":"native-plugin",[^}\n]*\}/g)].map((m) =>
    JSON.parse(m[0]),
  );
  for (const name of names)
    assert.ok(
      records.some((e) => e.name === name && e.sessionId === id),
      'built native hook ' + name,
    );
}

for (const harness of ['codex', 'opencode', 'openclaw'])
  test(
    `built ${harness} example: native calls, restart, version guard and fresh session`,
    {
      skip: process.env['HH_NATIVE_' + harness.toUpperCase()] !== '1',
      timeout: harness === 'openclaw' ? 600000 : 180000,
    },
    async () => {
      const directory = await mkdtemp((evidenceRoot ?? tmpdir()) + '/hh-built-' + harness + '-');
      const model = fixture();
      await new Promise((r) => model.server.listen(0, '127.0.0.1', r));
      const baseURL = 'http://127.0.0.1:' + model.server.address().port + '/v1';
      let service, sdk;
      const review = {
        harness,
        directory,
        artifacts,
        model: 'synthetic native provider',
        sessions: [],
        automatedChecksPassed: false,
        uiReviewed: false,
      };
      try {
        if (harness === 'codex') {
          const home = directory + '/home';
          review.home = home;
          await mkdir(home);
          await writeFile(
            home + '/config.toml',
            `model="fixture"\nmodel_provider="fixture"\napproval_policy="never"\n[model_providers.fixture]\nname="Synthetic"\nbase_url="${baseURL}"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\nrequest_max_retries=0\nstream_max_retries=0\n`,
          );
          const run = async (args) => {
            const execution = promisify(execFile)('codex', ['--no-daemon', ...args], {
              cwd: directory,
              env: {
                ...process.env,
                HH_ADAPTER_STATE_DIR: directory + '/bindings',
                CODEX_HOME: home,
                RUST_LOG: 'warn,codex_rmcp_client=info',
              },
              timeout: 30000,
              maxBuffer: 262144,
              detached: process.platform !== 'win32',
            });
            execution.child.stdin.end();
            try {
              return await execution;
            } finally {
              await stop(execution.child);
            }
          };
          await run(['plugin', 'marketplace', 'add', artifacts, '--json']);
          await run(['plugin', 'add', 'hh-harness-adapter-example@harness-example', '--json']);
          const flags = ['--skip-git-repo-check', '--dangerously-bypass-hook-trust'];
          // Codex JSON mode omits successful Hook notifications. Human mode
          // reports native completion; MCP's own stderr is captured at info level.
          const first = await run([
            'exec',
            '--color',
            'never',
            ...flags,
            'Read the demo goal and return its marker.',
          ]);
          assert.ok(model.marker && first.stdout.includes(model.marker));
          const id = first.stderr.match(/session id:\s+([a-f0-9-]+)/)?.[1];
          assert.ok(id, 'native session identity is reported');
          review.sessions.push({ nativeId: id, extensionVersion: '1', marker: model.marker });
          const second = await run([
            'exec',
            '--color',
            'never',
            'resume',
            ...flags,
            id,
            'Recall the previous marker without another tool call.',
          ]);
          assert.ok(second.stdout.includes(model.marker));
          assert.match(first.stderr, /hook:\s+SessionStart\s+Completed/);
          assert.match(first.stderr, /hook:\s+Stop\s+Completed/);
          hooks(first.stderr, id, ['tool.before', 'tool.after']);
          await run(['plugin', 'remove', 'hh-harness-adapter-example@harness-example', '--json']);
          await upgrade(artifacts + '/codex/entry.mjs');
          const manifestPath = artifacts + '/codex/.codex-plugin/plugin.json';
          const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
          manifest.version = '2.0.0';
          await writeFile(manifestPath, JSON.stringify(manifest));
          await run(['plugin', 'add', 'hh-harness-adapter-example@harness-example', '--json']);
          const beforeChanged = model.requestCount;
          await run([
            'exec',
            'resume',
            ...flags,
            id,
            'Do not reuse changed SDK configuration.',
          ]).catch(() => {});
          assert.equal(
            model.requestCount,
            beforeChanged,
            'native prompt hook blocks changed configuration',
          );
          review.configurationGuard = 'blocked-before-model';
          model.allowNewSession();
          const fresh = await run([
            'exec',
            '--color',
            'never',
            ...flags,
            'Read the demo goal and return its marker.',
          ]);
          assert.ok(fresh.stdout.includes(model.marker));
          review.sessions.push({
            nativeId: fresh.stderr.match(/session id:\s+([a-f0-9-]+)/)?.[1],
            extensionVersion: '2',
            marker: model.marker,
          });
          await run(['plugin', 'remove', 'hh-harness-adapter-example@harness-example', '--json']);
        } else {
          const env = {
            HH_ADAPTER_STATE_DIR: directory + '/bindings',
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            TMPDIR: process.env.TMPDIR,
          };
          let make, restart, entry;
          let priorLogs = '';
          if (harness === 'opencode') {
            await mkdir(directory + '/.opencode/plugins', { recursive: true });
            entry = directory + '/.opencode/plugins/example.js';
            await copyFile(artifacts + '/opencode/entry.js', entry);
            const config = {
              model: 'fixture/fixture',
              small_model: 'fixture/fixture',
              provider: {
                fixture: {
                  npm: '@ai-sdk/openai-compatible',
                  options: { baseURL, apiKey: 'synthetic' },
                  models: { fixture: { name: 'fixture', limit: { context: 32768, output: 1024 } } },
                },
              },
              permission: { '*': 'deny', read_goal: 'allow' },
              tools: { '*': false, read_goal: true },
            };
            service = start(
              'opencode',
              ['serve', '--hostname', '127.0.0.1', '--port', '0'],
              directory,
              {
                ...env,
                XDG_CONFIG_HOME: directory + '/config',
                XDG_DATA_HOME: directory + '/data',
                XDG_CACHE_HOME: directory + '/cache',
                XDG_STATE_HOME: directory + '/state',
                OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
                OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
                OPENCODE_SERVER_PASSWORD: 'synthetic-built-test',
                npm_config_registry: 'https://registry.npmjs.org',
              },
            );
            let baseUrl = (await ready(service, /http:\/\/127\.0\.0\.1:\d+/))[0];
            restart = async () => {
              await stop(service.child);
              priorLogs += service.logs;
              service = service.restart();
              baseUrl = (await ready(service, /http:\/\/127\.0\.0\.1:\d+/))[0];
            };
            make = () =>
              new Harness(
                new OpenCodeDriver({
                  baseUrl,
                  directory,
                  headers: {
                    authorization:
                      'Basic ' + Buffer.from('opencode:synthetic-built-test').toString('base64'),
                  },
                  model: { providerID: 'fixture', modelID: 'fixture' },
                  timeoutMs: 45000,
                }),
              );
          } else {
            const socket = createSocket();
            await new Promise((r) => socket.listen(0, '127.0.0.1', r));
            const port = socket.address().port;
            await new Promise((r) => socket.close(r));
            entry = artifacts + '/openclaw/entry.mjs';
            const pluginId = 'hh-harness-adapter-example';
            const config = {
              logging: { file: directory + '/gateway.log' },
              gateway: {
                mode: 'local',
                bind: 'loopback',
                port,
                auth: { mode: 'token', token: 'synthetic-built-test' },
              },
              plugins: {
                allow: [pluginId, 'openai'],
                load: { paths: [artifacts + '/openclaw'] },
                slots: { memory: 'none' },
                entries: {
                  [pluginId]: {
                    enabled: true,
                    hooks: { allowPromptInjection: true, allowConversationAccess: true },
                  },
                },
              },
              agents: {
                defaults: {
                  workspace: directory + '/workspace',
                  skipBootstrap: true,
                  model: { primary: 'fixture/fixture' },
                },
              },
              models: {
                providers: {
                  fixture: {
                    api: 'openai-completions',
                    baseUrl: baseURL,
                    apiKey: 'synthetic',
                    models: [
                      {
                        id: 'fixture',
                        name: 'fixture',
                        contextWindow: 32768,
                        maxTokens: 1024,
                        input: ['text'],
                      },
                    ],
                  },
                },
              },
              tools: { profile: 'full', allow: ['read_goal'], toolSearch: false },
              skills: { allowBundled: [] },
              cron: { enabled: false },
            };
            await writeFile(directory + '/config.json', JSON.stringify(config), { mode: 0o600 });
            service = start(
              process.env.HH_OPENCLAW_COMMAND ?? 'openclaw',
              ['gateway', '--allow-unconfigured'],
              directory,
              {
                ...env,
                OPENCLAW_STATE_DIR: directory + '/state',
                OPENCLAW_CONFIG_PATH: directory + '/config.json',
                OPENCLAW_DISABLE_BONJOUR: '1',
                OPENCLAW_EXEC_SHELL_SNAPSHOT: '0',
                OPENCLAW_NO_RESPAWN: '1',
                OPENCLAW_SKIP_CHANNELS: '1',
              },
            );
            review.url = 'http://127.0.0.1:' + port;
            await waitOpenClaw(service.child, 'http://127.0.0.1:' + port);
            restart = async () => {
              await stop(service.child);
              priorLogs += service.logs;
              service = service.restart();
              await waitOpenClaw(service.child, 'http://127.0.0.1:' + port);
            };
            const keys = generateKeyPairSync('ed25519');
            const deviceIdentity = {
              deviceId: createHash('sha256')
                .update(keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))
                .digest('hex'),
              publicKeyPem: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
              privateKeyPem: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
            };
            make = () =>
              new Harness(
                new OpenClawDriver({
                  url: 'ws://127.0.0.1:' + port,
                  token: 'synthetic-built-test',
                  deviceIdentity,
                  timeoutMs: 120000,
                }),
              );
          }
          sdk = make();
          const session = await sdk.createConversation();
          review.sessions.push({ ...session, extensionVersion: '1' });
          const first = await sdk.run(session.id, 'Read the demo goal and return its marker.');
          assert.equal(first.status, 'completed', JSON.stringify(model.errors));
          assert.equal(first.text, model.marker);
          review.sessions[0].marker = model.marker;
          await sdk.closeSession(session.id);
          await sdk.dispose();
          await restart();
          sdk = make();
          await sdk.resumeSession(session);
          const second = await sdk.run(
            session.id,
            'Recall the previous marker without another tool call.',
          );
          assert.equal(second.status, 'completed');
          assert.equal(second.text, model.marker);
          hooks(priorLogs + service.logs, session.nativeId);
          await sdk.closeSession(session.id);
          await sdk.dispose();
          await upgrade(entry);
          await restart();
          sdk = make();
          await sdk.resumeSession(session);
          const beforeChanged = model.requestCount;
          if (harness === 'openclaw') model.rejectContributions();
          const refused = await sdk.run(session.id, 'Do not reuse changed SDK configuration.');
          if (harness === 'opencode') {
            assert.equal(
              refused.status,
              'unknown',
              'native generic HTTP error is not evidence of execution failure',
            );
            assert.equal(
              model.requestCount,
              beforeChanged,
              'native prompt gate prevents model dispatch',
            );
          } else {
            assert.equal(
              refused.status,
              'completed',
              'OpenClaw owns the base loop and catches prompt errors',
            );
            assert.ok(model.requestCount > beforeChanged);
            assert.match(service.logs, /Native session configuration mismatch/);
          }
          await sdk.dispose();
          model.allowNewSession();
          review.configurationGuard =
            harness === 'openclaw' ? 'sdk-contributions-disabled' : 'blocked-before-model';
          sdk = make();
          const fresh = await sdk.createConversation();
          const updated = await sdk.run(fresh.id, 'Read the demo goal and return its marker.');
          assert.equal(updated.status, 'completed');
          assert.equal(updated.text, model.marker);
          review.sessions.push({ ...fresh, extensionVersion: '2', marker: model.marker });
          await sdk.closeSession(fresh.id);
        }
        model.verify();
        review.automatedChecksPassed = true;
      } catch (error) {
        evidenceFailed = true;
        throw new Error(
          String(error) +
            '; synthetic fixture errors: ' +
            JSON.stringify(model.errors) +
            '; native logs: ' +
            (service?.logs ?? ''),
        );
      } finally {
        await sdk?.dispose();
        if (evidenceRoot) {
          review.servicePid = service?.child.pid;
          await writeFile(directory + '/review.json', JSON.stringify(review, null, 2), {
            mode: 0o600,
          });
          retained.push({ service, model });
        } else {
          if (service) await stop(service.child);
          model.server.closeAllConnections();
          await new Promise((r) => model.server.close(r));
          await rm(directory, { recursive: true, force: true });
        }
      }
    },
  );
