import { waitOpenClaw } from './openclaw-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, generateKeyPairSync, createHash } from 'node:crypto';
import { build } from 'esbuild';
import { credentials } from './live-credentials.mjs';
const moduleURL =
  process.env.HH_ADAPTER_MODULE ?? new URL('./driver-fixture.mjs', import.meta.url).href;
const { Harness, OpenClawDriver } = await import(moduleURL);
const model = process.env.HH_LIVE_MODEL ?? 'gpt-6-luna';
const evidence = process.env.HH_EVIDENCE_DIR ? resolve(process.env.HH_EVIDENCE_DIR) : undefined;
const retained = [];
let failed = false;
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  try {
    process.platform === 'win32' ? child.kill() : process.kill(-child.pid, 'SIGTERM');
  } catch (e) {
    if (e.code !== 'ESRCH') throw e;
  }
  await new Promise((r) => setTimeout(r, 500));
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
  } catch (e) {
    if (e.code !== 'ESRCH') throw e;
  }
}
if (evidence)
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, async () => {
      for (const child of retained) await stop(child);
      process.exit(failed ? 1 : 0);
    });
async function records(root, sessionId) {
  const name = createHash('sha256').update(sessionId).digest('hex') + '.jsonl';
  return (await readFile(root + '/audit/' + name, 'utf8')).trim().split('\n').map(JSON.parse);
}
async function nativeCodexHistory(home, id) {
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = directory + '/' + entry.name;
      if (entry.isDirectory()) {
        const found = await walk(path);
        if (found) return found;
      } else if (entry.name.includes(id) && entry.name.endsWith('.jsonl')) return path;
    }
  };
  const path = await walk(home + '/sessions');
  assert.ok(path, 'native Codex conversation must be retained');
  return path;
}
for (const harness of ['codex', 'openclaw'])
  test(
    `live native ${harness} plugin: system injection, tool receipt and visible hook audit`,
    {
      skip:
        process.env.HH_LIVE_PLUGINS !== '1' ||
        process.env['HH_LIVE_' + harness.toUpperCase()] !== '1',
      timeout: 360000,
    },
    async () => {
      if (evidence) await mkdir(evidence, { recursive: true, mode: 0o700 });
      const root = await mkdtemp((evidence ?? tmpdir()) + '/hh-live-plugin-' + harness + '-');
      const token = randomUUID();
      let child, sdk, firstText, auditText;
      const review = { harness, model, root, automatedChecksPassed: false, uiReviewed: false };
      try {
        const auth = await credentials();
        const plugin = root + '/plugin',
          cwd = root + '/workspace';
        await mkdir(plugin);
        await mkdir(cwd);
        const extensionPath = fileURLToPath(
          new URL('./live-plugin-extension.mjs', import.meta.url),
        );
        const entrySource = `import{FileSessionBindings,createCodexPlugin,createOpenClawPlugin}from ${JSON.stringify(fileURLToPath(moduleURL))};import{liveExtension}from ${JSON.stringify(extensionPath)};const extension=liveExtension(${JSON.stringify(harness)});const bindings=new FileSessionBindings(process.env.HH_LIVE_AUDIT_DIR+'/bindings');`;
        const codexSource = `${entrySource}const plugin=createCodexPlugin({ extension, bindings });if(process.argv[2]==='mcp')plugin.serveStdio();else{try{let input='';for await(const part of process.stdin)input+=part;process.stdout.write(JSON.stringify(await plugin.handleHook(JSON.parse(input))))}catch{process.exitCode=2}finally{await plugin.dispose()}}`;
        const clawSource = `${entrySource}export default createOpenClawPlugin({ extension, options: {bindings} });`;
        await build({
          stdin: {
            contents: harness === 'codex' ? codexSource : clawSource,
            resolveDir: root,
            sourcefile: 'native-entry.mjs',
          },
          outfile: plugin + '/entry.mjs',
          bundle: true,
          platform: 'node',
          format: 'esm',
          target: 'node22',
          banner: {
            js: "import{createRequire as __makeRequire}from'node:module';const require=__makeRequire(import.meta.url);",
          },
        });
        const env = {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          HH_LIVE_AUDIT_DIR: root + '/audit',
          HH_LIVE_SYSTEM_TOKEN: token,
        };
        let sessionId;
        if (harness === 'codex') {
          const home = root + '/home';
          review.home = home;
          await mkdir(home);
          await writeFile(home + '/auth.json', JSON.stringify(auth.source), { mode: 0o600 });
          await writeFile(
            home + '/config.toml',
            `model=${JSON.stringify(model)}\napproval_policy="never"\n[features]\napps=false\n`,
          );
          await mkdir(plugin + '/.codex-plugin');
          await mkdir(root + '/.agents/plugins', { recursive: true });
          await writeFile(
            plugin + '/.codex-plugin/plugin.json',
            JSON.stringify({
              name: 'hh-live-plugin',
              version: '1.0.0',
              mcpServers: './.mcp.json',
              hooks: './hooks.json',
            }),
          );
          await writeFile(
            plugin + '/.mcp.json',
            JSON.stringify({
              mcpServers: {
                live_example: {
                  command: 'node',
                  args: ['entry.mjs', 'mcp'],
                  cwd: '.',
                  env_vars: ['HH_LIVE_AUDIT_DIR', 'HH_LIVE_SYSTEM_TOKEN'],
                  tools: {
                    read_goal: { approval_mode: 'approve' },
                    hook_receipts: { approval_mode: 'approve' },
                  },
                },
              },
            }),
          );
          await writeFile(
            plugin + '/hooks.json',
            JSON.stringify({
              hooks: Object.fromEntries(
                ['SessionStart', 'UserPromptSubmit', 'Stop'].map((name) => [
                  name,
                  [
                    {
                      hooks: [
                        {
                          type: 'command',
                          command: 'node "${PLUGIN_ROOT}/entry.mjs" hook',
                          timeout: 10,
                        },
                      ],
                    },
                  ],
                ]),
              ),
            }),
          );
          await writeFile(
            root + '/.agents/plugins/marketplace.json',
            JSON.stringify({
              name: 'hh-live',
              plugins: [{ name: 'hh-live-plugin', source: { source: 'local', path: './plugin' } }],
            }),
          );
          const run = async (args) => {
            const execution = promisify(execFile)('codex', ['--no-daemon', ...args], {
              cwd: root,
              env: { ...env, CODEX_HOME: home },
              timeout: 120000,
              maxBuffer: 524288,
              detached: process.platform !== 'win32',
            });
            execution.child.stdin.end();
            try {
              return await execution;
            } catch {
              throw new Error(
                'Native Codex plugin invocation failed; inspect the retained synthetic conversation',
              );
            } finally {
              await stop(execution.child);
            }
          };
          await run(['plugin', 'marketplace', 'add', root, '--json']);
          await run(['plugin', 'add', 'hh-live-plugin@hh-live', '--json']);
          const flags = ['--skip-git-repo-check', '--dangerously-bypass-hook-trust'];
          const first = await run([
            'exec',
            ...flags,
            'Read the synthetic demo goal. Return its marker and the instructed systemToken as JSON.',
          ]);
          firstText = first.stdout.trim();
          sessionId = first.stderr.match(/session id:\s+([a-f0-9-]+)/)?.[1];
          assert.ok(sessionId);
          review.nativeSessionId = sessionId;
          review.nativeHistory = await nativeCodexHistory(home, sessionId);
          const audit = await run([
            'exec',
            'resume',
            ...flags,
            sessionId,
            'Audit the hooks using hook_receipts exactly once. Return its JSON unchanged.',
          ]);
          auditText = audit.stdout.trim();
          await run(['plugin', 'remove', 'hh-live-plugin@hh-live', '--json']);
        } else {
          const id = 'hh-live-plugin';
          await writeFile(
            plugin + '/package.json',
            JSON.stringify({ name: id, type: 'module', openclaw: { extensions: ['./entry.mjs'] } }),
          );
          await writeFile(
            plugin + '/openclaw.plugin.json',
            JSON.stringify({
              id,
              name: 'Synthetic live plugin',
              contracts: { tools: ['read_goal', 'hook_receipts'] },
              configSchema: { type: 'object', properties: {}, additionalProperties: false },
            }),
          );
          const agent = root + '/state/agents/main/agent';
          await mkdir(agent, { recursive: true });
          await writeFile(
            agent + '/auth-profiles.json',
            JSON.stringify({
              version: 1,
              profiles: {
                'openai-codex:acceptance': {
                  type: 'oauth',
                  provider: 'openai-codex',
                  access: auth.access,
                  refresh: '',
                  expires: auth.expires,
                  accountId: auth.accountId,
                },
              },
            }),
            { mode: 0o600 },
          );
          const socket = createServer();
          await new Promise((r) => socket.listen(0, '127.0.0.1', r));
          const port = socket.address().port;
          await new Promise((r) => socket.close(r));
          const config = {
            logging: { file: root + '/gateway.log' },
            gateway: {
              mode: 'local',
              bind: 'loopback',
              port,
              auth: { mode: 'token', token: 'synthetic-live-plugin' },
            },
            plugins: {
              allow: [id, 'openai'],
              load: { paths: [plugin] },
              slots: { memory: 'none' },
              entries: {
                [id]: {
                  enabled: true,
                  hooks: { allowPromptInjection: true, allowConversationAccess: true },
                },
              },
            },
            agents: {
              defaults: {
                workspace: cwd,
                skipBootstrap: true,
                model: { primary: 'openai-codex/' + model },
              },
            },
            models: {
              providers: {
                'openai-codex': {
                  api: 'openai-codex-responses',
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
            tools: { profile: 'full', allow: ['read_goal', 'hook_receipts'] },
            skills: { allowBundled: [] },
            cron: { enabled: false },
          };
          await writeFile(root + '/config.json', JSON.stringify(config), { mode: 0o600 });
          child = spawn(
            process.env.HH_OPENCLAW_COMMAND ?? 'openclaw',
            ['gateway', '--allow-unconfigured'],
            {
              cwd,
              env: {
                ...env,
                OPENCLAW_STATE_DIR: root + '/state',
                OPENCLAW_CONFIG_PATH: root + '/config.json',
                OPENCLAW_DISABLE_BONJOUR: '1',
                OPENCLAW_EXEC_SHELL_SNAPSHOT: '0',
                OPENCLAW_NO_RESPAWN: '1',
                OPENCLAW_SKIP_CHANNELS: '1',
              },
              detached: process.platform !== 'win32',
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          child.stdout.resume();
          child.stderr.resume();
          await waitOpenClaw(child, 'http://127.0.0.1:' + port);
          review.url = 'http://127.0.0.1:' + port;
          const keys = generateKeyPairSync('ed25519');
          const deviceIdentity = {
            deviceId: createHash('sha256')
              .update(keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))
              .digest('hex'),
            publicKeyPem: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
            privateKeyPem: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
          };
          sdk = new Harness(
            new OpenClawDriver({
              url: 'ws://127.0.0.1:' + port,
              token: 'synthetic-live-plugin',
              deviceIdentity,
              timeoutMs: 120000,
            }),
          );
          const session = await sdk.createConversation();
          sessionId = session.nativeId;
          review.nativeSessionId = sessionId;
          review.session = session;
          const first = await sdk.run(
            session.id,
            'Read the synthetic demo goal. Return its marker and the instructed systemToken as JSON.',
          );
          assert.equal(first.status, 'completed');
          firstText = first.text;
          const audit = await sdk.run(
            session.id,
            'Audit the hooks using hook_receipts exactly once. Return its JSON unchanged.',
          );
          assert.equal(audit.status, 'completed');
          auditText = audit.text;
          await sdk.closeSession(session.id);
        }
        const actual = await records(root, sessionId);
        const calls = actual.filter((row) => row.type === 'execute');
        assert.equal(calls.filter((row) => row.tool === 'read_goal').length, 1);
        assert.equal(calls.filter((row) => row.tool === 'hook_receipts').length, 1);
        assert.deepEqual(JSON.parse(firstText), {
          marker: calls.find((row) => row.tool === 'read_goal').marker,
          systemToken: token,
        });
        const audit = JSON.parse(auditText);
        // Audit returns only hooks observed before this tool's receipt, not later hooks.
        const boundary = actual.findIndex(
          (row) => row.type === 'execute' && row.tool === 'hook_receipts',
        );
        const hooks = actual.slice(0, boundary).filter((row) => row.type === 'hook');
        for (const hook of actual.filter((row) => row.type === 'hook')) {
          assert.equal(hook.sessionId, sessionId);
          assert.equal(hook.origin, 'native-plugin');
        }
        assert.deepEqual(audit, {
          sessionId,
          origins: ['native-plugin'],
          hooks: hooks.map((hook) => hook.name),
        });
        const names = [
          'session.after',
          ...(harness === 'codex' ? ['run.before'] : []),
          'tool.before',
          'tool.after',
          'run.after',
        ];
        for (const name of names)
          assert.ok(audit.hooks.includes(name), 'native hook receipt ' + name);
        assert.ok(audit.hooks.indexOf('session.after') < audit.hooks.indexOf('tool.before'));
        assert.ok(audit.hooks.indexOf('tool.before') < audit.hooks.indexOf('tool.after'));
        assert.ok(audit.hooks.indexOf('tool.after') < audit.hooks.indexOf('run.after'));
        review.automatedChecksPassed = true;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        await sdk?.dispose();
        if (evidence) {
          review.firstText = firstText;
          review.auditText = auditText;
          review.servicePid = child?.pid;
          await writeFile(root + '/review.json', JSON.stringify(review, null, 2), { mode: 0o600 });
          if (child) retained.push(child);
        } else {
          await stop(child);
          await rm(root, { recursive: true, force: true });
        }
      }
    },
  );
