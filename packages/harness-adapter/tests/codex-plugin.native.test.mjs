import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { sendSyntheticResponse } from './responses-fixture.mjs';

test(
  'native Codex plugin: install, independent MCP tools, developer context, hooks, resume and uninstall',
  { skip: process.env.HH_NATIVE_CODEX !== '1', timeout: 90000 },
  async () => {
    const directory = await mkdtemp(tmpdir() + '/hh-codex-plugin-');
    const home = directory + '/home';
    const marketplace = directory + '/marketplace';
    const pluginRoot = marketplace + '/probe';
    const evidence = directory + '/hooks.ndjson';
    const nonce = randomUUID();
    const requests = [];
    const providerErrors = [];
    let count = 0;
    let searches = 0;
    let removed = false;
    const provider = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        requests.push(body);
        const system = (body.input ?? []).filter(
          (i) => i.role === 'developer' || i.role === 'system',
        );
        const occurrences = JSON.stringify(system).split('SYSTEM_PLUGIN_PROBE').length - 1;
        const candidates = [
          ...(body.tools ?? []),
          ...(body.input ?? [])
            .filter((i) => i.type === 'tool_search_output')
            .flatMap((i) => i.tools ?? []),
        ];
        const namespace = candidates.find(
          (t) =>
            t.type === 'namespace' &&
            t.name?.includes('mcp') &&
            t.tools?.some((child) => child.name === 'probe'),
        );
        const tool =
          namespace?.tools.find((child) => child.name === 'probe') ??
          candidates.find(
            (t) => t.type === 'function' && t.name?.includes('probe') && t.name?.includes('mcp'),
          );
        if (removed) {
          assert.equal(occurrences, 0);
          assert.equal(tool, undefined);
        } else {
          assert.equal(
            occurrences,
            1,
            'plugin instructions appear once in native developer/system channel',
          );
          if (
            !tool ||
            (searches === 0 && (body.tools ?? []).some((t) => t.type === 'tool_search'))
          ) {
            assert.ok(
              (body.tools ?? []).some((t) => t.type === 'tool_search'),
              'native tool or discovery must be advertised: ' +
                JSON.stringify((body.tools ?? []).map((t) => ({ type: t.type, name: t.name }))),
            );
            const n = ++count;
            assert.ok(++searches <= 4, 'native tool search must discover the installed plugin');
            sendSyntheticResponse(
              res,
              {
                type: 'tool_search_call',
                id: 'search_' + n,
                call_id: 'search_' + n,
                execution: 'client',
                arguments: { query: 'hh_sdk_probe probe synthetic nonce', limit: 5 },
              },
              'response_' + n,
            );
            return;
          }
          assert.deepEqual(tool.parameters.required, ['value']);
        }
        const output = (body.input ?? []).findLast((i) => i.type === 'function_call_output');
        if (output && !removed) assert.ok(JSON.stringify(output).includes(nonce));
        const n = ++count;
        const item =
          !removed && !output
            ? {
                type: 'function_call',
                id: 'fc_' + n,
                call_id: 'plugin_native_call_' + n,
                name: tool.name,
                ...(namespace ? { namespace: namespace.name } : {}),
                arguments: '{"value":"native"}',
                status: 'completed',
              }
            : {
                type: 'message',
                id: 'msg_' + n,
                status: 'completed',
                role: 'assistant',
                content: [
                  { type: 'output_text', text: removed ? 'removed' : nonce, annotations: [] },
                ],
              };
        sendSyntheticResponse(res, item, 'response_' + n);
      } catch (error) {
        providerErrors.push(String(error));
        res.writeHead(500);
        res.end(JSON.stringify({ error: { message: String(error) } }));
      }
    });
    await new Promise((r) => provider.listen(0, '127.0.0.1', r));
    const env = { ...process.env, CODEX_HOME: home };
    const execute = (args) =>
      new Promise((resolve, reject) => {
        const child = spawn('codex', ['--no-daemon', ...args], {
          cwd: directory,
          env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '',
          stderr = '';
        child.stdout.on('data', (bytes) => {
          stdout = (stdout + bytes).slice(-32768);
        });
        child.stderr.on('data', (bytes) => {
          stderr = (stderr + bytes).slice(-8192);
        });
        const timer = setTimeout(() => {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {}
        }, 25000);
        child.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {}
          resolve({ code, stdout, stderr });
        });
      });
    const successful = async (args) => {
      const result = await execute(args);
      assert.equal(
        result.code,
        0,
        result.stderr +
          '\n' +
          result.stdout +
          '\nFixture errors: ' +
          JSON.stringify(providerErrors.slice(-2)) +
          '\nNative entry evidence: ' +
          (await readFile(evidence, 'utf8').catch(() => 'none')),
      );
      return result;
    };
    try {
      for (const path of [
        home,
        marketplace + '/.agents/plugins',
        pluginRoot + '/hooks',
        pluginRoot + '/.codex-plugin',
      ])
        await mkdir(path, { recursive: true });
      await writeFile(
        home + '/config.toml',
        `model = "fixture"\nmodel_provider = "fixture"\napproval_policy = "never"\n[model_providers.fixture]\nname = "synthetic"\nbase_url = "http://127.0.0.1:${provider.address().port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n`,
      );
      await writeFile(
        marketplace + '/.agents/plugins/marketplace.json',
        JSON.stringify({
          name: 'acceptance',
          plugins: [{ name: 'hh-sdk-probe', source: { source: 'local', path: './probe' } }],
        }),
      );
      await writeFile(
        pluginRoot + '/.codex-plugin/plugin.json',
        JSON.stringify({
          name: 'hh-sdk-probe',
          version: '1.0.0',
          description: 'Synthetic SDK acceptance',
          mcpServers: './.mcp.json',
          hooks: './hooks/hooks.json',
        }),
      );
      await writeFile(
        pluginRoot + '/.mcp.json',
        JSON.stringify({
          mcpServers: {
            hh_sdk_probe: {
              command: 'node',
              args: ['entry.mjs', 'mcp'],
              cwd: '.',
              required: true,
              tools: { probe: { approval_mode: 'approve' } },
            },
          },
        }),
      );
      await writeFile(
        pluginRoot + '/hooks/hooks.json',
        JSON.stringify({
          hooks: Object.fromEntries(
            ['SessionStart', 'UserPromptSubmit', 'Stop'].map((name) => [
              name,
              [
                {
                  hooks: [
                    {
                      type: 'command',
                      command:
                        JSON.stringify(process.execPath) + ' "${PLUGIN_ROOT}/entry.mjs" hook',
                      timeout: 10,
                    },
                  ],
                },
              ],
            ]),
          ),
        }),
      );
      const moduleURL =
        process.env.HH_ADAPTER_MODULE ?? new URL('./driver-fixture.mjs', import.meta.url).href;
      await writeFile(
        pluginRoot + '/entry.mjs',
        `
        import {createCodexPlugin} from ${JSON.stringify(moduleURL)};
        import {appendFile} from 'node:fs/promises';
        import {existsSync} from 'node:fs';
        const log=async(event)=>appendFile(${JSON.stringify(evidence)},JSON.stringify(event)+'\\n');
        const plugin=createCodexPlugin({ extension: {id:'hh-sdk-probe',version:'1.0.0',systemPrompt:'SYSTEM_PLUGIN_PROBE',tools:[{
          name:'probe',description:'Return a synthetic nonce',
          inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},
          execute:async(input,context)=>{await log({event:'execute',...context});return {nonce:${JSON.stringify(nonce)}};}
        }],hooks:Object.fromEntries(['session.after','run.before','run.after','tool.before','tool.after'].map(name=>[name,async(e)=>{
          await log({event:name,...e});
          if(name==='run.before'&&existsSync(${JSON.stringify(directory + '/deny-run')}))throw new Error('synthetic denial');
        }]))} });
        if(process.argv[2]==='mcp') plugin.serveStdio();
        else {
          let body='';for await(const bytes of process.stdin){body+=bytes;if(body.length>1048576)throw new Error('Hook input too large');}
          try {process.stdout.write(JSON.stringify(await plugin.handleHook(JSON.parse(body))));}
          catch(error) {await log({event:'hook.failure',message:String(error)});process.stderr.write('Hook rejected');process.exitCode=2;}
          finally {await plugin.dispose();}
        }
      `,
      );
      const checked = spawnSync(process.execPath, ['--check', pluginRoot + '/entry.mjs']);
      assert.equal(checked.status, 0, checked.stderr.toString());
      await successful(['plugin', 'marketplace', 'add', marketplace, '--json']);
      await successful(['plugin', 'add', 'hh-sdk-probe@acceptance', '--json']);
      const runArgs = ['--json', '--skip-git-repo-check', '--dangerously-bypass-hook-trust'];
      // Trust bypass is per invocation, limited to our generated isolated synthetic plugin.
      const first = await successful([
        'exec',
        ...runArgs,
        'Call the installed probe tool and return its nonce.',
      ]);
      const rows = first.stdout.trim().split('\n').map(JSON.parse);
      const sessionId = rows.find((row) => row.type === 'thread.started')?.thread_id;
      assert.ok(sessionId);
      assert.ok(first.stdout.includes(nonce));
      const second = await successful([
        'exec',
        'resume',
        ...runArgs,
        sessionId,
        'Recall the previous nonce.',
      ]);
      assert.ok(second.stdout.includes(nonce));
      const events = (await readFile(evidence, 'utf8')).trim().split('\n').map(JSON.parse);
      const executions = events.filter((e) => e.event === 'execute');
      assert.equal(executions.length, 1);
      assert.equal(executions[0].sessionId, sessionId);
      assert.match(executions[0].callId, /^plugin_native_call_/);
      for (const name of ['session.after', 'run.before', 'run.after', 'tool.before', 'tool.after'])
        assert.ok(
          events.some((e) => e.event === name && e.sessionId === sessionId),
          'native hook ' + name,
        );
      await writeFile(directory + '/deny-run', 'synthetic');
      const beforeDenied = requests.length;
      const denied = await execute([
        'exec',
        'resume',
        ...runArgs,
        sessionId,
        'This request must be blocked.',
      ]);
      assert.notEqual(denied.code, null, 'native veto exits without the test deadline kill');
      assert.ok((await readFile(evidence, 'utf8')).includes('synthetic denial'));
      assert.equal(requests.length, beforeDenied, 'before hook prevents native model dispatch');
      await rm(directory + '/deny-run');
      await successful(['plugin', 'remove', 'hh-sdk-probe@acceptance', '--json']);
      removed = true;
      await successful(['exec', ...runArgs, 'Confirm removal.']);
      assert.ok(
        requests.length > beforeDenied,
        'post-uninstall session inspected native model input',
      );
    } finally {
      provider.closeAllConnections();
      await new Promise((r) => provider.close(r));
      await rm(directory, { recursive: true, force: true });
    }
  },
);
