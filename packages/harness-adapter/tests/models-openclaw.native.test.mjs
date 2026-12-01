import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { createServer as socketServer } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { Harness, OpenClawDriver } from './driver-fixture.mjs';
import { waitOpenClaw } from './openclaw-fixture.mjs';

test(
  'native OpenClaw: register hi harness custom model, retain native default and select another model per Session',
  { skip: process.env.HH_NATIVE_OPENCLAW_MODELS !== '1', timeout: 480000 },
  async (t) => {
    const directory = await mkdtemp(tmpdir() + '/hh-claw-models-');
    let child, h;
    t.after(async () => {
      await h?.dispose();
      if (child) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch (e) {
          if (e.code !== 'ESRCH') throw e;
        }
      }
      if (child) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
        child.stdout.destroy();
        child.stderr.destroy();
      }
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const requests = [];
    const provider = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push({ body, authorization: req.headers.authorization });
      res.setHeader('content-type', 'text/event-stream');
      const base = { id: 'answer', object: 'chat.completion.chunk', created: 1, model: body.model };
      for (const choice of [
        {
          index: 0,
          delta: { role: 'assistant', content: 'CLAW_MODEL_SELECTED' },
          finish_reason: null,
        },
        { index: 0, delta: {}, finish_reason: 'stop' },
      ])
        res.write('data: ' + JSON.stringify({ ...base, choices: [choice] }) + '\n\n');
      res.end('data: [DONE]\n\n');
    });
    await new Promise((r) => provider.listen(0, '127.0.0.1', r));
    t.after(async () => {
      provider.closeAllConnections();
      await new Promise((r) => provider.close(r));
    });
    const port = await new Promise((resolve) => {
      const s = socketServer();
      s.listen(0, '127.0.0.1', () => {
        const port = s.address().port;
        s.close(() => resolve(port));
      });
    });
    const config = {
      logging: { file: directory + '/gateway.log' },
      gateway: {
        mode: 'local',
        bind: 'loopback',
        port,
        auth: { mode: 'token', token: 'isolated-claw-token' },
      },
      plugins: { allow: ['openai'], slots: { memory: 'none' } },
      agents: {
        defaults: {
          workspace: directory + '/workspace',
          skipBootstrap: true,
          model: { primary: 'fixture/native-default' },
        },
      },
      models: {
        providers: {
          fixture: {
            api: 'openai-completions',
            baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
            apiKey: 'native-default-token',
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
    };
    await writeFile(directory + '/config.json', JSON.stringify(config), { mode: 0o600 });
    child = spawn(
      process.env.HH_OPENCLAW_COMMAND ?? 'openclaw',
      ['gateway', '--allow-unconfigured'],
      {
        cwd: directory,
        detached: true,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          OPENCLAW_STATE_DIR: directory + '/state',
          OPENCLAW_CONFIG_PATH: directory + '/config.json',
          OPENCLAW_DISABLE_BONJOUR: '1',
          OPENCLAW_EXEC_SHELL_SNAPSHOT: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let logs = '';
    child.stdout.on('data', (c) => {
      logs = (logs + c).slice(-6000);
    });
    child.stderr.on('data', (c) => {
      logs = (logs + c).slice(-6000);
    });
    await waitOpenClaw(child, 'http://127.0.0.1:' + port, 240000).catch((error) => {
      throw new Error(error.message + '\n' + logs);
    });
    const keys = generateKeyPairSync('ed25519');
    const deviceIdentity = {
      deviceId: createHash('sha256')
        .update(keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))
        .digest('hex'),
      publicKeyPem: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      privateKeyPem: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    };
    const custom = {
      provider: 'hh-synthetic',
      id: 'selected-model',
      protocol: 'chat-completions',
      baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
      apiKey: 'custom-model-token',
    };
    h = new Harness(
      new OpenClawDriver({
        url: 'ws://127.0.0.1:' + port,
        token: 'isolated-claw-token',
        agentId: 'main',
        deviceIdentity,
        customModels: [custom],
      }),
    );
    const catalog = await h.listModels();
    assert.ok(catalog.some((m) => m.id === custom.id && m.provider === custom.provider));
    const saved = JSON.parse(await readFile(directory + '/config.json', 'utf8'));
    assert.equal(saved.agents.defaults.model.primary, 'fixture/native-default');
    assert.equal(saved.agents.defaults.models, undefined);
    const session = await h.createConversation({
      model: { id: custom.id, provider: custom.provider },
    });
    const result = await h.run(session.id, 'Reply CLAW_MODEL_SELECTED.');
    assert.equal(result.status, 'completed', logs);
    assert.match(result.text, /CLAW_MODEL_SELECTED/);
    assert.ok(requests.length > 0);
    assert.ok(
      requests.every(
        (r) => r.body.model === custom.id && r.authorization === 'Bearer ' + custom.apiKey,
      ),
    );
  },
);
