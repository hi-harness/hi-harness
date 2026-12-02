import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { sendSyntheticResponse } from './responses-fixture.mjs';
const { Harness, CodexDriver } = await import(
  process.env.HH_ADAPTER_MODULE ?? './driver-fixture.mjs'
);

test(
  'native Codex: in-session system prompt replacement replaces the wire instructions in place',
  { skip: process.env.HH_NATIVE_CODEX !== '1', timeout: 60000 },
  async () => {
    const nonce = randomUUID();
    const requests = [];
    let count = 0;
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        requests.push(JSON.stringify(body));
        sendSyntheticResponse(
          res,
          {
            type: 'message',
            id: 'msg_' + ++count,
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: nonce, annotations: [] }],
          },
          'response_' + count,
        );
      } catch (error) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: { message: String(error) } }));
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const cwd = await mkdtemp(tmpdir() + '/hh-codex-prompt-native-');
    const port = server.address().port;
    await mkdir(cwd + '/goal-workspace');
    await writeFile(
      cwd + '/config.toml',
      `model = "fixture"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "synthetic"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n`,
    );
    const h = new Harness(
      new CodexDriver({
        cwd: cwd + '/goal-workspace',
        env: { ...process.env, CODEX_HOME: cwd },
        model: 'fixture',
        modelProvider: 'fixture',
        timeoutMs: 15000,
      }),
    );
    try {
      const session = await h.createConversation({
        cwd: cwd + '/goal-workspace',
        systemPrompt: 'OLD_PROMPT_' + nonce,
      });
      const first = await h.run(session.id, 'First turn.');
      assert.equal(first.status, 'completed');
      assert.ok(
        requests[0].includes('OLD_PROMPT_' + nonce),
        'first turn carries the original prompt',
      );

      const updated = await h.setSessionSystemPrompt(session.id, 'NEW_PROMPT_' + nonce);
      assert.notEqual(
        updated.config,
        session.config,
        'prompt change updates the session fingerprint',
      );

      const second = await h.run(session.id, 'Second turn.');
      assert.equal(second.status, 'completed');
      assert.ok(
        requests[1].includes('NEW_PROMPT_' + nonce),
        'second turn carries the replacement prompt',
      );
      assert.ok(
        !requests[1].includes('OLD_PROMPT_' + nonce),
        'the original prompt no longer reaches the model',
      );
      assert.ok(requests[1].includes(nonce), 'resume preserves the native conversation history');
    } finally {
      await h.dispose();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
