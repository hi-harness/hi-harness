import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Harness, CodexDriver, OpenCodeDriver } from './driver-fixture.mjs';
import { sendSyntheticResponse } from './responses-fixture.mjs';
for (const kind of ['codex', 'opencode'])
  test(
    `native ${kind}: hi harness custom model catalog and per-session selection reach the provider`,
    { skip: process.env.HH_NATIVE_MODELS !== '1', timeout: 90000 },
    async (t) => {
      const directory = await mkdtemp(tmpdir() + '/hh-model-native-' + kind + '-');
      let child, h;
      t.after(async () => {
        await h?.dispose();
        if (child) {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch (error) {
            if (error.code !== 'ESRCH') throw error;
          }
          child.stdout.destroy();
          child.stderr.destroy();
          await new Promise((r) =>
            child.exitCode !== null || child.signalCode ? r() : child.once('exit', r),
          );
        }
        await rm(directory, { recursive: true, force: true });
      });
      const requests = [];
      const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        requests.push({ body, authorization: req.headers.authorization });
        if (kind === 'codex')
          sendSyntheticResponse(
            res,
            {
              type: 'message',
              id: 'answer',
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'MODEL_SELECTED', annotations: [] }],
            },
            'response',
          );
        else {
          res.setHeader('content-type', 'text/event-stream');
          const base = {
            id: 'answer',
            object: 'chat.completion.chunk',
            created: 1,
            model: body.model,
          };
          res.write(
            'data: ' +
              JSON.stringify({
                ...base,
                choices: [
                  {
                    index: 0,
                    delta: { role: 'assistant', content: 'MODEL_SELECTED' },
                    finish_reason: null,
                  },
                ],
              }) +
              '\n\n',
          );
          res.write(
            'data: ' +
              JSON.stringify({
                ...base,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
              }) +
              '\n\n',
          );
          res.end('data: [DONE]\n\n');
        }
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      t.after(async () => {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
      });
      const custom = {
        provider: 'hh-synthetic',
        id: 'selected-model',
        protocol: kind === 'codex' ? 'responses' : 'chat-completions',
        baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
        apiKey: 'isolated-model-token',
      };
      if (kind === 'codex')
        h = new Harness(
          new CodexDriver({
            cwd: directory,
            env: { ...process.env, CODEX_HOME: directory },
            customModels: [custom],
            modelProvider: custom.provider,
          }),
        );
      else {
        child = spawn('opencode', ['serve', '--pure', '--hostname', '127.0.0.1', '--port', '0'], {
          cwd: directory,
          detached: true,
          env: {
            ...process.env,
            XDG_CONFIG_HOME: directory + '/config',
            XDG_DATA_HOME: directory + '/data',
            XDG_CACHE_HOME: directory + '/cache',
            XDG_STATE_HOME: directory + '/state',
            OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
            OPENCODE_CONFIG_CONTENT: '{}',
            OPENCODE_SERVER_PASSWORD: 'isolated-server-token',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const baseUrl = await new Promise((resolve, reject) => {
          let text = '';
          const timer = setTimeout(() => reject(Error('startup deadline')), 30000);
          child.on('error', reject);
          child.once('exit', () => reject(Error('native exited')));
          const read = (chunk) => {
            text = (text + chunk).slice(-8192);
            const m = text.match(/http:\/\/127\.0\.0\.1:\d+/);
            if (m) {
              clearTimeout(timer);
              resolve(m[0]);
            }
          };
          child.stdout.on('data', read);
          child.stderr.on('data', read);
        });
        h = new Harness(
          new OpenCodeDriver({
            baseUrl,
            directory,
            headers: {
              authorization:
                'Basic ' + Buffer.from('opencode:isolated-server-token').toString('base64'),
            },
            customModels: [custom],
          }),
        );
      }
      const models = await h.listModels();
      assert.ok(
        models.some(
          (m) => m.id === custom.id && m.provider === custom.provider && m.source === 'custom',
        ),
      );
      assert.ok(!JSON.stringify(models).includes(custom.apiKey));
      const session = await h.createConversation({
        model: { id: custom.id, provider: custom.provider },
      });
      const result = await h.run(session.id, 'Reply MODEL_SELECTED.');
      assert.equal(result.status, 'completed');
      assert.match(result.text, /MODEL_SELECTED/);
      assert.ok(requests.length > 0);
      assert.ok(
        requests.every(
          (r) => r.body.model === custom.id && r.authorization === 'Bearer ' + custom.apiKey,
        ),
      );
    },
  );
