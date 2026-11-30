import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  exerciseExecution,
  injectModelFault,
  verifyNativeFailures,
  sendSyntheticResponse,
} from './responses-fixture.mjs';
const { Harness, CodexDriver } = await import(
  process.env.HH_ADAPTER_MODULE ?? './driver-fixture.mjs'
);

test(
  'native Codex: system instructions, tool roundtrip, terminal result and persistent resume',
  { skip: process.env.HH_NATIVE_CODEX !== '1', timeout: 60000 },
  async () => {
    const nonce = randomUUID();
    const requests = [];
    let count = 0;
    let delay = 0;
    const fault = {};
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (await injectModelFault(res, fault)) return;
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        requests.push(body);
        assert.ok(JSON.stringify(body).includes('SYSTEM_PROBE_314'));
        assert.ok(JSON.stringify(body).includes('SESSION_PROMPT_ONLY'));
        assert.ok(
          JSON.stringify(body).includes('goal-workspace'),
          'native context uses session cwd',
        );
        assert.ok(
          !body.tools.some((t) => t.name === 'hidden_probe'),
          'unselected tool is not exposed',
        );
        const output = (body.input ?? []).findLast((i) => i.type === 'function_call_output');
        const tool = (body.tools ?? []).find((t) => t.name === 'probe');
        assert.ok(tool, 'native model request contains injected tool');
        const n = ++count;
        if (output)
          assert.ok(
            JSON.stringify(output).includes(nonce),
            'native tool result contains random host output',
          );
        const item = !output
          ? {
              type: 'function_call',
              id: 'fc_' + n,
              call_id: 'call_' + n,
              name: tool.name,
              arguments: '{"value":"native"}',
              status: 'completed',
            }
          : {
              type: 'message',
              id: 'msg_' + n,
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: nonce, annotations: [] }],
            };
        sendSyntheticResponse(res, item, 'response_' + n);
      } catch (error) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: { message: String(error) } }));
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const cwd = await mkdtemp(tmpdir() + '/hh-codex-e2e-');
    const port = server.address().port;
    const sessionOptions = {
      cwd: cwd + '/goal-workspace',
      systemPrompt: 'SESSION_PROMPT_ONLY',
      toolNames: ['probe'],
    };
    await mkdir(sessionOptions.cwd);
    await writeFile(
      cwd + '/config.toml',
      `model = "fixture"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "synthetic"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n`,
    );
    let h;
    const hooks = [];
    let executed = 0;
    const ext = {
      id: 'probe',
      version: '1',
      systemPrompt: 'SYSTEM_PROBE_314',
      tools: [
        {
          name: 'probe',
          description: 'Return test nonce',
          inputSchema: {
            type: 'object',
            properties: { value: { type: 'string' } },
            required: ['value'],
            additionalProperties: false,
          },
          execute: async () => {
            executed++;
            return { nonce };
          },
        },
      ],
      hooks: {
        'tool.before': async (e) => hooks.push(e.name),
        'tool.after': async (e) => hooks.push(e.name),
      },
    };
    const make = (timeoutMs = 15000) => {
      const value = new Harness(
        new CodexDriver({
          cwd,
          env: { ...process.env, CODEX_HOME: cwd },
          model: 'fixture',
          modelProvider: 'fixture',
          timeoutMs,
        }),
      );
      value.mount(ext);
      value.mount({
        id: 'hidden',
        version: '1',
        tools: [
          {
            name: 'hidden_probe',
            description: 'Not allowed in this session',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            execute: async () => {
              throw new Error('Unselected tool executed');
            },
          },
        ],
      });
      return value;
    };
    try {
      h = make();
      const session = await h.createConversation(sessionOptions);
      const { result: first } = await exerciseExecution(h, session.id, 'Invoke probe.');
      assert.equal(first.status, 'completed');
      assert.equal(first.text, nonce);
      assert.equal(executed, 1);
      assert.deepEqual(hooks, ['tool.before', 'tool.after']);
      await h.closeSession(session.id);
      await h.dispose();
      h = make();
      const resumed = await h.resumeSession(session, sessionOptions);
      assert.equal(resumed.nativeId, session.nativeId);
      const second = await h.run(session.id, 'Recall the previous result.');
      assert.equal(second.status, 'completed');
      assert.equal(second.text, nonce);
      await h.closeSession(session.id);
      await h.dispose();
      h = make();
      await h.resumeSession(session, sessionOptions);
      await verifyNativeFailures(h, session.id, fault);
      await h.closeSession(session.id);
      await h.dispose();
      // Leave time for the native receipt; expire while the model stream is pending.
      delay = 1000;
      h = make(400);
      await h.resumeSession(session, sessionOptions);
      const uncertain = await h.run(session.id, 'Recall the previous result again.');
      assert.equal(uncertain.status, 'unknown');
      assert.ok(uncertain.nativeId, 'acknowledged turn identity retained after deadline');
      let recovered;
      for (let n = 0; n < 30; n++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        recovered = await h.reconcileRun(session.id);
        if (recovered.status !== 'unknown') break;
      }
      assert.equal(recovered.status, 'completed');
      assert.equal(recovered.text, nonce);
      assert.equal(executed, 1, 'reconciliation never repeats the business tool');
      await h.closeSession(session.id);
      h.unmount('probe');
      assert.ok(requests.length >= 3);
    } finally {
      await h?.dispose();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
