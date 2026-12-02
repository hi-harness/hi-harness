import { waitOpenClaw } from './openclaw-fixture.mjs';
import { credentials } from './live-credentials.mjs';
import { exerciseExecution } from './responses-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, generateKeyPairSync, createHash } from 'node:crypto';
const moduleURL =
  process.env.HH_ADAPTER_MODULE ?? new URL('./driver-fixture.mjs', import.meta.url).href;
const { Harness, CodexDriver, OpenCodeDriver, OpenClawDriver, ExtensionBridge } = await import(
  moduleURL
);
const model = process.env.HH_LIVE_MODEL ?? 'gpt-6-luna';
const evidenceRoot = process.env.HH_EVIDENCE_DIR ? resolve(process.env.HH_EVIDENCE_DIR) : undefined;
const retained = [];
let evidenceFailed = false;
async function shutdownEvidence() {
  for (const entry of retained) {
    if (entry.service) await stop(entry.service.child);
    await entry.bridge?.dispose();
  }
  process.exit(evidenceFailed ? 1 : 0);
}
if (evidenceRoot) {
  process.once('SIGINT', shutdownEvidence);
  process.once('SIGTERM', shutdownEvidence);
}

function probe() {
  const marker = randomUUID(),
    systemToken = randomUUID(),
    calls = [],
    hooks = [];
  const steering = {};
  const extension = {
    id: 'live-acceptance',
    version: '1',
    systemPrompt: `This is a synthetic SDK acceptance. Do not inspect files or use built-in tools. First request: call acceptance_probe exactly once with {"value":"demo"}. Return only a JSON object {"marker": <tool marker>, "systemToken": "${systemToken}"}. On a recall request, use the previous tool marker from history without calling a tool. On a steering acceptance request, call acceptance_probe again even if it was called earlier, then follow the latest user instruction for your final answer instead of the JSON format. Parse the JSON tool result: marker must be the UUID value of its marker property, never the whole serialized tool result. Never invent a marker.`,
    tools: [
      {
        name: 'acceptance_probe',
        description: 'Return a synthetic unpredictable receipt marker',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string', enum: ['demo'] } },
          required: ['value'],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          assert.deepEqual(input, { value: 'demo' });
          calls.push(context);
          if (steering.arrived) {
            steering.arrived.resolve();
            await steering.release.promise;
          }
          return { marker };
        },
      },
    ],
    hooks: Object.fromEntries(
      [
        'session.before',
        'session.after',
        'run.before',
        'run.after',
        'tool.before',
        'tool.after',
      ].map((name) => [name, async (event) => hooks.push(event)]),
    ),
  };
  return { extension, marker, systemToken, calls, hooks, steering };
}
async function exerciseSteering(sdk, session, p) {
  const marker = 'STEER_' + randomUUID();
  p.steering.arrived = Promise.withResolvers();
  p.steering.release = Promise.withResolvers();
  const run = sdk.startRun(
    session.id,
    'Steering acceptance: call acceptance_probe once with value demo, then answer ORIGINAL_PLAN. A new instruction may arrive while the tool runs; follow that latest instruction.',
  );
  const accepted = await run.accepted;
  let control;
  try {
    await Promise.race([
      p.steering.arrived.promise,
      run.result.then(() => {
        throw new Error('Agent finished without entering the steering tool');
      }),
    ]);
    control = await sdk.steer(
      run.id,
      'Change of plan: after the running tool finishes, reply with exactly ' +
        marker +
        ' and nothing else. Do not call any more tools.',
    );
    assert.equal(control.status, 'accepted');
  } finally {
    p.steering.release.resolve();
  }
  const result = await run.result;
  assert.equal(result.status, 'completed');
  assert.equal(result.nativeId, accepted.nativeRunId);
  assert.equal(result.text.trim(), marker);
  return { accepted, control, result };
}
async function exercise(make, p, t, directory) {
  let sdk;
  try {
    sdk = make();
    sdk.mount(p.extension);
    const session = await sdk.createConversation();
    assert.equal(sdk.getSession(session.id).nativeId, session.nativeId);
    assert.deepEqual(sdk.listSessions(), [session]);
    assert.throws(() => sdk.unmount(p.extension.id), /in use/);
    const input =
      'Call the acceptance tool, then report its marker and the instructed systemToken as JSON.';
    const execution =
      session.harness === 'opencode' ? undefined : await exerciseExecution(sdk, session.id, input);
    const first = execution?.result ?? (await sdk.run(session.id, input));
    if (evidenceRoot)
      await writeFile(
        directory + '/session.json',
        JSON.stringify(
          {
            automatedChecksPassed: false,
            uiReviewed: false,
            model,
            session,
            first,
            hooks: p.hooks,
            toolExecutions: p.calls.length,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
    if (first.status !== 'completed') {
      t.diagnostic(
        JSON.stringify({
          outcome: first.status,
          toolExecutions: p.calls.length,
          hooks: p.hooks.map((e) => e.name),
        }),
      );
    }
    assert.equal(first.status, 'completed');
    assert.deepEqual(JSON.parse(first.text), { marker: p.marker, systemToken: p.systemToken });
    assert.equal(p.calls.length, 1);
    assert.equal(p.calls[0].sessionId, session.id);
    assert.ok(p.calls[0].callId && first.nativeId);
    await sdk.closeSession(session.id);
    sdk.unmount(p.extension.id);
    await sdk.dispose();
    sdk = make();
    sdk.mount(p.extension);
    assert.equal((await sdk.resumeSession(session)).nativeId, session.nativeId);
    const second = await sdk.run(
      session.id,
      'Recall the previous marker and systemToken as JSON without calling any tool.',
    );
    assert.equal(second.status, 'completed');
    assert.deepEqual(JSON.parse(second.text), { marker: p.marker, systemToken: p.systemToken });
    assert.equal(
      p.calls.length,
      1,
      'native persistent history is recalled without repeating execution',
    );
    assert.notEqual(first.nativeId, second.nativeId);
    for (const name of [
      'session.before',
      'session.after',
      'run.before',
      'run.after',
      'tool.before',
      'tool.after',
    ])
      assert.ok(
        p.hooks.some(
          (e) => e.name === name && e.sessionId === session.id && e.origin === 'control',
        ),
      );
    const steering =
      session.harness === 'opencode' ? undefined : await exerciseSteering(sdk, session, p);
    await sdk.closeSession(session.id);
    sdk.unmount(p.extension.id);
    await sdk.dispose();
    if (evidenceRoot)
      await writeFile(
        directory + '/session.json',
        JSON.stringify(
          {
            automatedChecksPassed: true,
            model,
            session,
            first,
            second,
            hooks: p.hooks,
            toolExecutions: p.calls.length,
            instructions: p.extension.systemPrompt,
            executionReceipt: execution?.receipt,
            executionEvents: execution?.events,
            steering,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
    t.diagnostic(
      JSON.stringify({
        harness: session.harness,
        model,
        sessionId: session.nativeId,
        firstRunId: first.nativeId,
        resumedRunId: second.nativeId,
      }),
    );
  } finally {
    await sdk?.dispose();
  }
}
function start(command, args, cwd, env) {
  const child = spawn(command, args, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (b) => {
    logs = (logs + b).slice(-32768);
  });
  child.stderr.on('data', (b) => {
    logs = (logs + b).slice(-32768);
  });
  return {
    child,
    get logs() {
      return logs;
    },
    async ready(pattern) {
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const match = logs.match(pattern);
        if (match) return match;
        if (child.exitCode !== null) throw new Error('Live native service failed to start');
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('Live native service startup deadline');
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
// Explicit opt-in only. Credentials stay in an isolated directory; refresh tokens
// are withheld so acceptance cannot rotate or modify the host's existing login.
for (const harness of ['codex', 'opencode', 'openclaw'])
  test(
    `live ${harness} model: all common APIs, private system instruction, tool receipt and persistent resume`,
    { skip: process.env['HH_LIVE_' + harness.toUpperCase()] !== '1', timeout: 360000 },
    async (t) => {
      if (evidenceRoot) await mkdir(evidenceRoot, { recursive: true, mode: 0o700 });
      const directory = await mkdtemp(
        (evidenceRoot ? evidenceRoot + '/' : tmpdir() + '/') + 'hh-live-' + harness + '-',
      );
      const cwd = directory + '/workspace';
      const p = probe();
      let service, bridge, review;
      let passed = false;
      try {
        const auth = await credentials();
        await mkdir(cwd);
        if (harness === 'codex') {
          const home = directory + '/home';
          await mkdir(home);
          await writeFile(home + '/auth.json', JSON.stringify(auth.source), { mode: 0o600 });
          await writeFile(
            home + '/config.toml',
            `model = ${JSON.stringify(model)}\n[features]\nplugins=false\napps=false\n`,
          );
          review = {
            harness,
            home,
            cwd,
            command: 'CODEX_HOME=' + JSON.stringify(home) + ' codex --no-daemon resume',
          };
          await exercise(
            () =>
              new Harness(
                new CodexDriver({
                  cwd,
                  env: { ...process.env, CODEX_HOME: home },
                  model,
                  timeoutMs: 90000,
                }),
              ),
            p,
            t,
            directory,
          );
        } else {
          bridge = await ExtensionBridge.listen(p.extension.tools);
          const env = {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            TMPDIR: process.env.TMPDIR,
          };
          let make;
          if (harness === 'opencode') {
            await mkdir(cwd + '/.opencode/plugins', { recursive: true });
            await writeFile(
              cwd + '/.opencode/plugins/acceptance.js',
              `import {createOpenCodeBridgePlugin} from ${JSON.stringify(moduleURL)};export default createOpenCodeBridgePlugin({ connection: JSON.parse(process.env.HH_BRIDGE_CONNECTION) });`,
            );
            await mkdir(directory + '/data/opencode', { recursive: true });
            await writeFile(
              directory + '/data/opencode/auth.json',
              JSON.stringify({
                openai: {
                  type: 'oauth',
                  access: auth.access,
                  refresh: '',
                  expires: auth.expires,
                  accountId: auth.accountId,
                },
              }),
              { mode: 0o600 },
            );
            // Keep built-in plugins: the native Codex OAuth loader activates this provider.
            const config = {
              model: 'openai/' + model,
              small_model: 'openai/' + model,
              permission: { '*': 'deny', acceptance_probe: 'allow' },
              tools: { '*': false, acceptance_probe: true },
            };
            service = start(
              'opencode',
              [
                '--print-logs',
                '--log-level',
                'ERROR',
                'serve',
                '--hostname',
                '127.0.0.1',
                '--port',
                '0',
              ],
              cwd,
              {
                ...env,
                XDG_CONFIG_HOME: directory + '/config',
                XDG_DATA_HOME: directory + '/data',
                XDG_CACHE_HOME: directory + '/cache',
                XDG_STATE_HOME: directory + '/state',
                OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
                OPENCODE_SERVER_PASSWORD: 'synthetic-live-test',
                HH_BRIDGE_CONNECTION: JSON.stringify(bridge.connection()),
                npm_config_registry: 'https://registry.npmjs.org',
              },
            );
            const baseUrl = (await service.ready(/http:\/\/127\.0\.0\.1:\d+/))[0];
            review = { harness, url: baseUrl, cwd };
            const providerState = await fetch(
              baseUrl + '/provider?directory=' + encodeURIComponent(cwd),
              {
                headers: {
                  authorization:
                    'Basic ' + Buffer.from('opencode:synthetic-live-test').toString('base64'),
                },
              },
            ).then((r) => r.json());
            const openai = providerState.all?.find((entry) => entry.id === 'openai');
            assert.ok(
              openai?.models?.[model],
              'native OpenCode catalogue must contain the selected model',
            );
            make = () =>
              new Harness(
                new OpenCodeDriver({
                  baseUrl,
                  directory: cwd,
                  headers: {
                    authorization:
                      'Basic ' + Buffer.from('opencode:synthetic-live-test').toString('base64'),
                  },
                  model: { providerID: 'openai', modelID: model },
                  timeoutMs: 90000,
                  bridge,
                }),
              );
          } else {
            const plugin = directory + '/plugin';
            await mkdir(plugin);
            const pluginId = 'hh-live-acceptance';
            await writeFile(
              plugin + '/package.json',
              JSON.stringify({
                name: pluginId,
                type: 'module',
                openclaw: { extensions: ['./entry.mjs'] },
              }),
            );
            await writeFile(
              plugin + '/openclaw.plugin.json',
              JSON.stringify({
                id: pluginId,
                name: 'Synthetic live acceptance',
                contracts: { tools: ['acceptance_probe'] },
                configSchema: { type: 'object', properties: {}, additionalProperties: false },
              }),
            );
            await writeFile(
              plugin + '/entry.mjs',
              `import{readFileSync}from 'node:fs';import{upsertAuthProfile}from 'openclaw/plugin-sdk/provider-auth';import{createOpenClawBridgePlugin}from ${JSON.stringify(moduleURL)};export default api=>{upsertAuthProfile(JSON.parse(readFileSync(process.env.HH_ACCEPTANCE_AUTH_PROFILE,'utf8')));createOpenClawBridgePlugin({ connection: JSON.parse(process.env.HH_BRIDGE_CONNECTION), tools: JSON.parse(process.env.HH_BRIDGE_TOOLS) })(api)};`,
            );
            const state = directory + '/state',
              agent = state + '/agents/main/agent';
            await mkdir(agent, { recursive: true });
            await writeFile(
              directory + '/acceptance-auth.json',
              JSON.stringify({
                // Seed the current native credential store through its public API, not legacy JSON.
                profileId: 'openai:acceptance',
                agentDir: agent,
                credential: {
                  type: 'oauth',
                  provider: 'openai',
                  access: auth.access,
                  refresh: '',
                  expires: auth.expires,
                  accountId: auth.accountId,
                },
              }),
              { mode: 0o600 },
            );
            const socket = createServer();
            await new Promise((r) => socket.listen(0, '127.0.0.1', r));
            const port = socket.address().port;
            await new Promise((r) => socket.close(r));
            const config = {
              logging: { file: directory + '/gateway.log' },
              gateway: {
                mode: 'local',
                bind: 'loopback',
                port,
                auth: { mode: 'token', token: 'synthetic-live-test' },
              },
              plugins: {
                allow: [pluginId, 'openai'],
                load: { paths: [plugin] },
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
                  workspace: cwd,
                  skipBootstrap: true,
                  model: { primary: 'openai/' + model },
                },
              },
              models: {
                providers: {
                  openai: {
                    api: 'openai-chatgpt-responses',
                    agentRuntime: { id: 'openclaw' },
                    baseUrl: 'https://chatgpt.com/backend-api',
                    models: [
                      {
                        id: model,
                        name: model,
                        contextWindow: 262144,
                        maxTokens: 4096,
                        input: ['text'],
                      },
                    ],
                  },
                },
              },
              tools: { profile: 'full', allow: ['acceptance_probe'] },
              skills: { allowBundled: [] },
              cron: { enabled: false },
            };
            await writeFile(directory + '/config.json', JSON.stringify(config), { mode: 0o600 });
            service = start(
              process.env.HH_OPENCLAW_COMMAND ?? 'openclaw',
              ['gateway', '--allow-unconfigured'],
              cwd,
              {
                ...env,
                OPENCLAW_STATE_DIR: state,
                OPENCLAW_CONFIG_PATH: directory + '/config.json',
                OPENCLAW_DISABLE_BONJOUR: '1',
                OPENCLAW_EXEC_SHELL_SNAPSHOT: '0',
                OPENCLAW_NO_RESPAWN: '1',
                OPENCLAW_SKIP_CHANNELS: '1',
                HH_BRIDGE_CONNECTION: JSON.stringify(bridge.connection()),
                HH_BRIDGE_TOOLS: JSON.stringify(bridge.declarations()),
                HH_ACCEPTANCE_AUTH_PROFILE: directory + '/acceptance-auth.json',
              },
            );
            await waitOpenClaw(service.child, 'http://127.0.0.1:' + port, 180000);
            review = { harness, url: 'http://127.0.0.1:' + port, cwd };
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
                  token: 'synthetic-live-test',
                  deviceIdentity,
                  timeoutMs: 90000,
                  bridge,
                }),
              );
          }
          await exercise(make, p, t, directory);
        }
        if (evidenceRoot)
          await writeFile(
            directory + '/review.json',
            JSON.stringify(
              {
                ...review,
                automatedChecksPassed: true,
                uiReviewed: false,
                ownerPid: process.pid,
                servicePid: service?.child.pid,
              },
              null,
              2,
            ),
            { mode: 0o600 },
          );
        passed = true;
      } catch (error) {
        evidenceFailed = true;
        if (evidenceRoot && service)
          await writeFile(directory + '/startup.log', service.logs, { mode: 0o600 });
        if (evidenceRoot)
          await writeFile(
            directory + '/review.json',
            JSON.stringify(
              { ...review, harness, automatedChecksPassed: false, uiReviewed: false },
              null,
              2,
            ),
            { mode: 0o600 },
          );
        throw error;
      } finally {
        if (evidenceRoot && passed) {
          retained.push({ service, bridge });
        } else {
          if (service) await stop(service.child);
          await bridge?.dispose();
          if (!evidenceRoot) await rm(directory, { recursive: true, force: true });
        }
      }
    },
  );
