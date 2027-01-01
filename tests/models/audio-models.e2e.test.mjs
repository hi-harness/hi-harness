import { piInstallations } from '../fixtures/pi-cli.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { createGatewayClient, createChatClient } from '../../packages/client-sdk/dist/index.js';
import { sendSyntheticResponse } from '../../packages/harness-adapter/tests/responses-fixture.mjs';

// PCM WAV, one sample of silence.
const wave = Buffer.from(
  '524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000',
  'hex',
);
const transcript = '这是一段测试录音。';
for (const kind of ['pi', 'codex'])
  test(
    kind +
      ' transcribes an attachment and delivers playable speech with independent plugin credentials',
    { skip: kind === 'codex' && process.env.HH_NATIVE_CODEX !== '1', timeout: 60000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'hh-audio-plugins-'));
      let service, attachment;
      const errors = [],
        operations = [];
      const server = createServer(async (req, res) => {
        try {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const bytes = Buffer.concat(chunks);
          if (req.url === '/asr/audio/transcriptions') {
            operations.push('asr');
            assert.equal(req.headers.authorization, 'Bearer asr-key');
            const form = await new Response(bytes, {
              headers: { 'content-type': req.headers['content-type'] },
            }).formData();
            assert.equal(form.get('model'), 'asr-fixture');
            assert.equal(form.get('file').name, 'voice.wav');
            assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()), wave);
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ text: transcript }));
            return;
          }
          if (req.method === 'GET' && ['/asr/models', '/tts/models'].includes(req.url)) {
            const id = req.url.split('/')[1];
            assert.equal(req.headers.authorization, 'Bearer ' + id + '-key');
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ data: [{ id: id + '-fixture' }] }));
            return;
          }
          const body = JSON.parse(bytes);
          if (req.url === '/tts/audio/speech') {
            operations.push('tts');
            assert.equal(req.headers.authorization, 'Bearer tts-key');
            assert.deepEqual(body, {
              model: 'tts-fixture',
              input: transcript,
              voice: 'alloy',
              response_format: 'wav',
            });
            res.setHeader('content-type', 'audio/wav');
            res.end(wave);
            return;
          }
          if (kind === 'codex' && req.url === '/v1/analytics/codex/turn-costs') {
            assert.equal(req.method, 'POST');
            assert.equal(req.headers.authorization, 'Bearer chat-key');
            res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
            return;
          }
          assert.equal(req.url, '/v1/responses');
          const reply = body.input.filter((item) => item.type === 'function_call_output').at(-1);
          const output =
            reply && (typeof reply.output === 'string' ? reply.output : reply.output[0].text);
          let name, args;
          if (!reply) {
            name = 'transcribe_audio';
            args = { path: attachment };
          } else if (reply.call_id === 'transcribe_audio') {
            name = 'read_aloud';
            assert.equal(JSON.parse(output).text, transcript);
            args = { text: transcript };
          } else if (reply.call_id === 'read_aloud') {
            name = 'request_output';
            const { path } = JSON.parse(output);
            args = {
              reason: 'direct_reply',
              content: {
                type: 'artifacts',
                data: {
                  artifacts: [{ type: 'audio', title: '朗读', description: transcript, ref: path }],
                },
              },
            };
          } else {
            assert.match(output, /written/);
          }
          const id = randomUUID();
          sendSyntheticResponse(
            res,
            name
              ? {
                  type: 'function_call',
                  id: 'fc_' + id,
                  name,
                  call_id: name,
                  arguments: JSON.stringify(args),
                }
              : {
                  type: 'message',
                  id: 'msg_' + id,
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'Done.', annotations: [] }],
                },
            'resp_' + id,
          );
        } catch (e) {
          errors.push(String(e));
          res.writeHead(400).end(String(e));
        }
      });
      await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
      t.after(async () => {
        await service?.stop();
        server.closeAllConnections();
        await new Promise((ok) => server.close(ok));
        await rm(root, { recursive: true, force: true, maxRetries: 5 });
      });
      const url = 'http://127.0.0.1:' + server.address().port;
      const token = randomUUID(),
        runtimeConfigPath = join(root, 'runtime.json');
      await writeFile(
        runtimeConfigPath,
        JSON.stringify({
          profiles: [
            {
              kind,
              profileId: kind,
              cwd: root,
              ...(kind === 'codex' ? { codexHome: root, model: 'chat-fixture' } : {}),
            },
          ],
        }),
      );
      service = await startRuntimeService(
        readConfig(
          {},
          {
            version: 1,
            logLevel: 'silent',
            storage: { dataRoot: root },
            gateway: { port: 0 },
            agent: { config: { workspaceRoot: join(root, 'workspaces') } },
            accounts: [{ tenantId: 'test', accountId: 'owner', token }],
            runtimeConfigPath,
            models: {
              providers: {
                local: {
                  protocol: 'responses',
                  model: 'chat-fixture',
                  baseUrl: url + '/v1',
                  apiKey: 'chat-key',
                },
              },
            },
          },
        ),
        kind === 'pi' ? { harnessInstallations: piInstallations } : {},
      );
      const gateway = createGatewayClient({ baseUrl: service.url, token });
      const chat = createChatClient({
        request: (path, method = 'GET', body) => gateway.request(method, path, body),
      });
      const tools = async () =>
        (await gateway.request('GET', '/v1/runtime-extension')).tools.map((tool) => tool.name);
      async function save(id, enabled, revision = null) {
        return gateway.request('POST', '/v1/plugins/openai-' + id + '/http/settings', {
          enabled,
          expectedRevision: revision,
          model: id + '-fixture',
          baseUrl: url + '/' + id,
          ...(revision === null ? { apiKey: id + '-key' } : {}),
        });
      }
      assert.ok(!(await tools()).includes('read_aloud'));
      const asr = await save('asr', true);
      assert.ok((await tools()).includes('transcribe_audio'));
      assert.ok(!(await tools()).includes('read_aloud'));
      await save('tts', true);
      assert.ok((await tools()).includes('read_aloud'));
      const { workspace } = await gateway.request('GET', '/v1/me/workspace');
      const dir = join(workspace, '.hh-attachments', randomUUID());
      await mkdir(dir, { recursive: true });
      attachment = join(dir, 'voice.wav');
      await writeFile(attachment, wave);
      const { conversationId } = await chat.main(kind);
      await chat.selectRuntime(conversationId, {
        profileId: kind,
        model: { provider: 'hh-local', id: 'chat-fixture' },
        permission: 'ask',
      });
      await chat.send(conversationId, '转写并朗读 [voice.wav](<' + attachment + '>)', 'audio-test');
      let view;
      try {
        await t.waitFor(
          async () => {
            view = await chat.get(conversationId);
            assert.ok(['succeeded', 'failed'].includes(view.status));
          },
          { timeout: 35000, interval: 40 },
        );
      } finally {
        assert.deepEqual(errors, []);
      }
      assert.equal(view.status, 'succeeded');
      assert.deepEqual(operations, ['asr', 'tts']);
      assert.equal(view.artifacts[0].type, 'audio');
      assert.deepEqual(await chat.previewArtifact(conversationId, view.artifacts[0].id), {
        kind: 'audio',
        mimeType: 'audio/wav',
        base64: wave.toString('base64'),
      });
      await save('asr', false, asr.revision);
      assert.ok(!(await tools()).includes('transcribe_audio'));
      assert.ok((await tools()).includes('read_aloud'));
    },
  );
