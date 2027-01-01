import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { createServer as socketServer } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { managedProviderOverlay } from '../../apps/runtime-service/dist/launch/managed-harnesses.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createFileSecretStore } from '../../packages/credentials/dist/index.js';
import { createRuntimeModelSettings } from '../../packages/runtime/dist/index.js';
import {
  Harness,
  CodexDriver,
  OpenCodeDriver,
  OpenClawDriver,
} from '../../packages/harness-adapter/tests/driver-fixture.mjs';
import { sendSyntheticResponse } from '../../packages/harness-adapter/tests/responses-fixture.mjs';
import { waitOpenClaw } from '../../packages/harness-adapter/tests/openclaw-fixture.mjs';

for (const kind of ['codex', 'opencode', 'openclaw'])
  test(
    `native ${kind}: product account proxy accepts the native protocol and binds business attribution`,
    { skip: process.env.HH_NATIVE_PRODUCT_MODELS !== '1', timeout: 360000 },
    async (t) => {
      const root = await mkdtemp(tmpdir() + '/hh-native-product-model-' + kind + '-');
      const context = {
        scope: { tenantId: 'test', accountId: 'synthetic', agentId: 'pa' },
        principalId: 'synthetic',
        requestId: 'request',
        traceId: 'trace',
      };
      const storage = await openSqliteStorage({ dataRoot: root });
      let child, h, settings;
      t.after(async () => {
        try {
          await h?.dispose();
        } finally {
          if (child) {
            for (const signal of ['SIGTERM', 'SIGKILL']) {
              try {
                process.kill(-child.pid, signal);
              } catch (error) {
                if (error.code !== 'ESRCH') throw error;
              }
              if (signal === 'SIGTERM') await new Promise((r) => setTimeout(r, 500));
            }
            child.stdout.destroy();
            child.stderr.destroy();
          }
          await settings?.close();
          await storage.close();
          await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
      });
      const requests = [];
      let count = 0;
      const provider = createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        requests.push(body);
        if (req.url === '/responses')
          sendSyntheticResponse(
            res,
            {
              type: 'message',
              id: 'answer-' + ++count,
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'PRODUCT_MODEL_PROXY_OK', annotations: [] }],
            },
            'response-' + count,
          );
        else {
          res.setHeader('content-type', 'text/event-stream');
          const base = {
            id: 'answer-' + ++count,
            object: 'chat.completion.chunk',
            created: 1,
            model: body.model,
          };
          for (const choice of [
            {
              index: 0,
              delta: { role: 'assistant', content: 'PRODUCT_MODEL_PROXY_OK' },
              finish_reason: null,
            },
            { index: 0, delta: {}, finish_reason: 'stop' },
          ])
            res.write('data: ' + JSON.stringify({ ...base, choices: [choice] }) + '\n\n');
          res.end('data: [DONE]\n\n');
        }
      });
      await new Promise((r) => provider.listen(0, '127.0.0.1', r));
      t.after(async () => {
        provider.closeAllConnections();
        await new Promise((r) => provider.close(r));
      });
      const protocol = kind === 'openclaw' ? 'chat-completions' : 'responses';
      const calls = [];
      settings = createRuntimeModelSettings({
        storage,
        secrets: createFileSecretStore(root + '/auth/models.json'),
        assertUnused: async () => {},
        providers: [
          {
            id: 'account-fixture',
            name: 'Account fixture',
            runtimes: { [kind]: [protocol] },
            models: async () => [
              { id: 'selected-model', name: 'Selected', source: 'custom', available: true },
            ],
            forward: async (owner, input) => {
              calls.push({ owner, input });
              return fetch(
                'http://127.0.0.1:' +
                  provider.address().port +
                  (input.protocol === 'responses' ? '/responses' : '/chat/completions'),
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(input.body),
                  signal: input.signal,
                },
              );
            },
          },
        ],
      });
      const selection = (await settings.registry.list(context, { kind, protocols: [protocol] }))[0];
      const binding = await settings.registry.resolve(
        context,
        { kind, protocols: [protocol] },
        selection,
        'business-session',
      );
      binding.beginRun('product-run');
      const customModels = [binding.model];
      if (kind === 'codex')
        h = new Harness(
          new CodexDriver({
            cwd: root,
            env: { ...process.env, CODEX_HOME: root },
            customModels,
            modelProvider: binding.model.provider,
          }),
        );
      else if (kind === 'opencode') {
        const overlay = root + '/opencode.json';
        await writeFile(overlay, '{}', { mode: 0o600 });
        child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
          cwd: root,
          detached: true,
          env: {
            ...process.env,
            XDG_CONFIG_HOME: root + '/config',
            XDG_DATA_HOME: root + '/data',
            XDG_CACHE_HOME: root + '/cache',
            XDG_STATE_HOME: root + '/state',
            OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
            OPENCODE_CONFIG: overlay,
            HOME: root,
            OPENCODE_SERVER_PASSWORD: 'synthetic-native',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const baseUrl = await new Promise((resolve, reject) => {
          let output = '';
          const timer = setTimeout(() => reject(Error('startup deadline')), 30000);
          child.on('error', reject);
          const read = (bytes) => {
            output = (output + bytes).slice(-8192);
            const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
            if (match) {
              clearTimeout(timer);
              resolve(match[0]);
            }
          };
          child.stdout.on('data', read);
          child.stderr.on('data', read);
        });
        h = new Harness(
          new OpenCodeDriver({
            baseUrl,
            directory: root,
            writeProviders: managedProviderOverlay(overlay, {}),
            headers: {
              authorization: 'Basic ' + Buffer.from('opencode:synthetic-native').toString('base64'),
            },
            customModels,
          }),
        );
      } else {
        const port = await new Promise((resolve) => {
          const s = socketServer();
          s.listen(0, '127.0.0.1', () => {
            const p = s.address().port;
            s.close(() => resolve(p));
          });
        });
        await writeFile(
          root + '/gateway.json',
          JSON.stringify({
            logging: { file: root + '/gateway.log' },
            gateway: {
              mode: 'local',
              bind: 'loopback',
              port,
              auth: { mode: 'token', token: 'synthetic-native-claw' },
            },
            plugins: { allow: ['openai'], slots: { memory: 'none' } },
            agents: {
              defaults: {
                workspace: root + '/workspace',
                skipBootstrap: true,
                model: { primary: 'fixture/native-default' },
              },
            },
            models: {
              providers: {
                fixture: {
                  api: 'openai-completions',
                  baseUrl: 'http://127.0.0.1:' + provider.address().port,
                  apiKey: 'synthetic',
                  models: [
                    {
                      id: 'native-default',
                      name: 'Native',
                      contextWindow: 32768,
                      maxTokens: 1024,
                      input: ['text'],
                    },
                  ],
                },
              },
            },
            tools: { profile: 'full', allow: ['session_status'], toolSearch: false },
            skills: { allowBundled: [] },
            cron: { enabled: false },
          }),
          { mode: 0o600 },
        );
        child = spawn(
          process.env.HH_OPENCLAW_COMMAND ?? 'openclaw',
          ['gateway', '--allow-unconfigured'],
          {
            cwd: root,
            detached: true,
            env: {
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              TMPDIR: process.env.TMPDIR,
              OPENCLAW_STATE_DIR: root + '/state',
              OPENCLAW_CONFIG_PATH: root + '/gateway.json',
              OPENCLAW_DISABLE_BONJOUR: '1',
              OPENCLAW_EXEC_SHELL_SNAPSHOT: '0',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let logs = '';
        child.stdout.on('data', (bytes) => {
          logs = (logs + bytes).slice(-4000);
        });
        child.stderr.on('data', (bytes) => {
          logs = (logs + bytes).slice(-4000);
        });
        await waitOpenClaw(child, 'http://127.0.0.1:' + port, 240000).catch((error) => {
          throw Error(error.message + '\n' + logs);
        });
        const keys = generateKeyPairSync('ed25519');
        const deviceIdentity = {
          deviceId: createHash('sha256')
            .update(keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))
            .digest('hex'),
          publicKeyPem: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
          privateKeyPem: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
        };
        h = new Harness(
          new OpenClawDriver({
            url: 'ws://127.0.0.1:' + port,
            token: 'synthetic-native-claw',
            agentId: 'main',
            deviceIdentity,
            managedGateway: true,
            customModels,
          }),
        );
      }
      const session = await h.createConversation({
        model: { id: binding.model.id, provider: binding.model.provider },
      });
      const result = await h.run(session.id, 'Reply PRODUCT_MODEL_PROXY_OK.');
      assert.equal(result.status, 'completed', JSON.stringify(result));
      assert.match(result.text, /PRODUCT_MODEL_PROXY_OK/);
      assert.ok(requests.length > 0);
      assert.ok(requests.every((body) => body.model === 'selected-model'));
      assert.ok(
        calls.every(
          (call) =>
            call.owner.principalId === 'synthetic' &&
            call.input.conversationId === 'business-session' &&
            call.input.runId === 'product-run',
        ),
      );
      assert.equal(
        (await fetch(binding.model.baseUrl + '/responses', { method: 'POST', body: '{}' })).status,
        401,
      );
      assert.deepEqual(await settings.api.list(context), []);
      if (kind === 'opencode') {
        await h.dispose();
        h = undefined;
        assert.deepEqual(JSON.parse(await readFile(root + '/opencode.json', 'utf8')).provider, {});
      }
    },
  );
