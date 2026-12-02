import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Harness, CodexDriver } from './driver-fixture.mjs';
import { sendSyntheticResponse } from './responses-fixture.mjs';

test(
  'native Codex reports per-Run usage across tool calls and a resumed thread',
  {
    skip: process.env.HH_NATIVE_CODEX !== '1',
    timeout: 30000,
  },
  async () => {
    let requests = 0;
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const n = ++requests;
      const tool = body.tools.find((t) => t.name === 'probe');
      const item =
        n === 1
          ? {
              type: 'function_call',
              id: 'fc_probe',
              call_id: 'call_probe',
              name: tool.name,
              arguments: '{}',
              status: 'completed',
            }
          : {
              type: 'message',
              id: 'msg_' + n,
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Synthetic complete', annotations: [] }],
            };
      sendSyntheticResponse(res, item, 'response_' + n);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const root = await mkdtemp(tmpdir() + '/hh-native-token-');
    await writeFile(
      root + '/config.toml',
      `model = "fixture"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "synthetic"\nbase_url = "http://127.0.0.1:${server.address().port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n`,
    );
    const make = () => {
      const h = new Harness(
        new CodexDriver({
          cwd: root,
          env: { ...process.env, CODEX_HOME: root },
          model: 'fixture',
          modelProvider: 'fixture',
        }),
      );
      h.mount({
        id: 'usage-probe',
        version: '1',
        tools: [
          {
            name: 'probe',
            description: 'Synthetic probe',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            execute: async () => ({ ok: true }),
          },
        ],
      });
      return h;
    };
    const collect = async (h, id) => {
      const run = h.startRun(id, 'Synthetic probe');
      const events = [];
      for await (const event of run.events()) events.push(event);
      assert.equal((await run.result).status, 'completed');
      h.releaseRun(run.id);
      return events.filter((e) => e.type === 'usage.updated').at(-1)?.usage;
    };
    let h = make();
    try {
      const session = await h.createConversation();
      assert.deepEqual(await collect(h, session.id), {
        inputTokens: 200,
        cachedInputTokens: 0,
        outputTokens: 20,
        reasoningOutputTokens: 0,
        totalTokens: 220,
      });
      await h.closeSession(session.id);
      await h.dispose();
      h = make();
      await h.resumeSession(session);
      assert.deepEqual(await collect(h, session.id), {
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 10,
        reasoningOutputTokens: 0,
        totalTokens: 110,
      });
      assert.equal(requests, 3);
      await h.closeSession(session.id);
    } finally {
      await h.dispose();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  },
);
