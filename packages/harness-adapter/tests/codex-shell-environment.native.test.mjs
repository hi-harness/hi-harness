import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Harness, CodexDriver } from './driver-fixture.mjs';
import { sendSyntheticResponse } from './responses-fixture.mjs';

for (const [policy, native] of [
  ['inherit="none"', false],
  ['inherit="core"\nfilters={KEEP="include",HTTP_PROXY="exclude","UNRELATED_*"="exclude"}', false],
  ['inherit="none"\ninclude_only=["KEEP"]\nexclude=["*PROXY*"]', false],
  ['inherit="none"', true],
]) {
  test(
    `native Codex shell environment (${native ? 'sidechat' : 'managed'}): ${policy}`,
    {
      skip: process.env.HH_NATIVE_CODEX !== '1',
      timeout: 60000,
    },
    async (t) => {
      const directory = await mkdtemp(tmpdir() + '/hh-codex-shell-native-');
      const configuration = `[shell_environment_policy]\n${policy}\nset={KEEP="kept"}\n`;
      await writeFile(directory + '/config.toml', configuration);
      const values = {
        HTTP_PROXY: 'http://hh:synthetic-proxy-token@127.0.0.1:1',
        http_proxy: 'http://hh:synthetic-proxy-token@127.0.0.1:1',
        SSL_CERT_FILE: '/tmp/synthetic-ca.pem',
        HH_SESSION_ID: 'stale-provider-value',
      };
      let requestCount = 0;
      const outputs = [];
      const server = createServer(async (req, res) => {
        let text = '';
        for await (const chunk of req) text += chunk;
        const body = JSON.parse(text);
        requestCount++;
        if (requestCount % 2 === 1) {
          sendSyntheticResponse(
            res,
            {
              type: 'function_call',
              id: 'fc-' + requestCount,
              call_id: 'call-' + requestCount,
              name: 'exec_command',
              status: 'completed',
              arguments: JSON.stringify({
                cmd: 'printf "proxy=%s|lower=%s|ca=%s|keep=%s|secret=%s|session=%s" "$HTTP_PROXY" "$http_proxy" "$SSL_CERT_FILE" "$KEEP" "$SYNTHETIC_API_KEY" "$HH_SESSION_ID"',
                login: false,
                max_output_tokens: 200,
              }),
            },
            'response-' + requestCount,
          );
        } else {
          outputs.push(body.input.filter((item) => item.type === 'function_call_output').at(-1));
          sendSyntheticResponse(
            res,
            {
              type: 'message',
              id: 'answer-' + requestCount,
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'done', annotations: [] }],
            },
            'response-' + requestCount,
          );
        }
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      let disposed = 0;
      const driverOptions = {
        cwd: directory,
        commandArgs: ['--no-daemon'],
        env: { ...process.env, CODEX_HOME: directory, SYNTHETIC_API_KEY: 'must-not-inherit' },
        customModels: [
          {
            provider: 'hh-fixture',
            id: 'fixture',
            protocol: 'responses',
            baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
          },
        ],
        modelProvider: 'hh-fixture',
        sandbox: 'workspace-write',
        config: { model: 'fixture' },
        preserveNativeSession: native,
        shellEnvironment: {
          async prepare() {
            return values;
          },
          async dispose() {
            disposed++;
          },
        },
      };
      let driver;
      let harness;
      t.after(async () => {
        await harness?.dispose();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await rm(directory, { recursive: true, force: true });
      });
      driver = new CodexDriver(driverOptions);
      harness = new Harness(driver);
      const options = {
        model: { provider: 'hh-fixture', id: 'fixture' },
        permission: 'full',
        env: { HH_SESSION_ID: 'native-binding' },
      };
      let session;
      if (native) {
        const workspace = await harness.workspace();
        const thread = await workspace.createThread({ projectId: null, cwd: directory });
        await assert.rejects(
          harness.continueConversation(thread.id, options),
          /Native RPC rejected/,
        );
        // hi harness's first send names the new thread before attaching its execution session.
        await workspace.renameThread(thread.id, 'Synthetic shell context');
        session = await harness.continueConversation(thread.id, options);
      } else session = await harness.createConversation(options);
      async function verify() {
        const result = await harness.run(session.id, 'Read the synthetic shell environment.');
        assert.equal(result.status, 'completed', JSON.stringify(result));
        assert.ok(outputs.at(-1), 'a real native shell result must reach the synthetic model');
        assert.ok(
          JSON.stringify(outputs.at(-1)).includes(
            `proxy=${values.HTTP_PROXY}|lower=${values.http_proxy}|ca=${values.SSL_CERT_FILE}|keep=kept|secret=|session=native-binding`,
          ),
          JSON.stringify(outputs.at(-1)),
        );
        assert.ok(!JSON.stringify(outputs.at(-1)).includes('must-not-inherit'));
      }
      await verify();
      await driver.setSystemPrompt(session.nativeId, 'Updated host instruction.');
      await verify();
      await harness.closeSession(session.id);
      await harness.dispose();
      assert.equal(disposed, 1);
      driver = new CodexDriver(driverOptions);
      harness = new Harness(driver);
      session = await harness.resumeSession(session, options);
      await verify();
      await harness.dispose();
      assert.equal(disposed, 2);
      assert.equal(await readFile(directory + '/config.toml', 'utf8'), configuration);
    },
  );
}
