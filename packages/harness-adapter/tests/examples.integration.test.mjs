import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

async function invokeCodex(entry) {
  const hook = promisify(execFile)(process.execPath, [entry, 'hook']);
  hook.child.stdin.end(
    JSON.stringify({
      hook_event_name: 'SessionStart',
      session_id: 'native-example',
      source: 'startup',
    }),
  );
  await hook;
  const child = spawn(process.execPath, [entry, 'mcp'], { stdio: 'pipe' });
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  let nextId = 0;
  const pending = new Map();
  lines.on('line', (line) => {
    const frame = JSON.parse(line);
    const operation = pending.get(frame.id);
    if (operation) {
      clearTimeout(operation.timer);
      pending.delete(frame.id);
      if (frame.error) operation.reject(new Error('MCP example rejected request'));
      else operation.resolve(frame.result);
    }
  });
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('MCP example deadline'));
      }, 3000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  try {
    await request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'synthetic-example-test', version: '1' },
    });
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
    );
    assert.equal((await request('tools/list', {})).tools[0].name, 'read_goal');
    const result = await request('tools/call', {
      name: 'read_goal',
      arguments: { goalId: 'demo' },
      _meta: { threadId: 'native-example', callId: 'native-example-call' },
    });
    assert.equal(result.isError, undefined);
    return JSON.parse(result.content[0].text);
  } finally {
    lines.close();
    for (const operation of pending.values()) clearTimeout(operation.timer);
    child.kill('SIGTERM');
  }
}

test(
  'packaged examples build independent native shells and call the same synthetic capability',
  { timeout: 20000 },
  async () => {
    const buildScript = fileURLToPath(
      new URL(process.env.HH_ADAPTER_EXAMPLES_BUILD ?? '../examples/build.mjs', import.meta.url),
    );
    const output = await mkdtemp(tmpdir() + '/hh-built-examples-');
    const previousState = process.env.HH_ADAPTER_STATE_DIR;
    process.env.HH_ADAPTER_STATE_DIR = output + '/bindings';
    try {
      await promisify(execFile)(process.execPath, [buildScript, output], { cwd: output });
      const check = (result) => {
        assert.equal(result.id, 'demo');
        assert.equal(result.status, 'demo');
        assert.match(result.marker, /^[a-f0-9-]{36}$/);
      };
      check(await invokeCodex(output + '/codex/entry.mjs'));
      const codePlugin = (await import(pathToFileURL(output + '/opencode/entry.js').href)).default;
      const hooks = await codePlugin();
      await hooks.event({
        event: { type: 'session.created', properties: { info: { id: 'native-example' } } },
      });
      check(
        JSON.parse(
          await hooks.tool.read_goal.execute(
            { goalId: 'demo' },
            { sessionID: 'native-example', callID: 'code-call' },
          ),
        ),
      );
      const clawPlugin = (await import(pathToFileURL(output + '/openclaw/entry.mjs').href)).default;
      const lifecycle = new Map();
      let tool;
      clawPlugin({
        registerTool: (factory) => {
          tool = factory;
        },
        on: (name, handler) => lifecycle.set(name, handler),
      });
      tool = tool({ sessionId: 'native-example' });
      check(JSON.parse((await tool.execute('claw-call', { goalId: 'demo' })).content[0].text));
      await lifecycle.get('gateway_stop')();
      const manifest = JSON.parse(
        await readFile(output + '/codex/.codex-plugin/plugin.json', 'utf8'),
      );
      assert.equal(manifest.mcpServers, './.mcp.json');
      assert.equal(
        JSON.parse(await readFile(output + '/openclaw/package.json', 'utf8')).openclaw
          .extensions[0],
        './entry.mjs',
      );
    } finally {
      if (previousState === undefined) delete process.env.HH_ADAPTER_STATE_DIR;
      else process.env.HH_ADAPTER_STATE_DIR = previousState;
      await rm(output, { recursive: true, force: true });
    }
  },
);
