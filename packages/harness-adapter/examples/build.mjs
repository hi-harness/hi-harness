import { build } from 'esbuild';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const output = resolve(process.argv[2] ?? '.runtime/harness-adapter-example');
const name = 'hh-harness-adapter-example';
const selection = JSON.parse(
  await readFile(new URL('../dist/harness-selection.json', import.meta.url), 'utf8'),
);
for (const harness of ['codex', 'opencode', 'openclaw'].filter((kind) =>
  selection.drivers.includes(kind),
)) {
  await mkdir(output + '/' + harness, { recursive: true });
  await build({
    entryPoints: [fileURLToPath(new URL('./' + harness + '.mjs', import.meta.url))],
    outfile: output + '/' + harness + '/entry.' + (harness === 'opencode' ? 'js' : 'mjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    conditions: ['hh-bundle'],
    banner: {
      js: "import {createRequire as __hhCreateRequire} from 'node:module';const require=__hhCreateRequire(import.meta.url);",
    },
  });
}
const json = async (path, body) =>
  writeFile(output + '/' + path, JSON.stringify(body, null, 2) + '\n');
if (selection.drivers.includes('codex')) {
  await mkdir(output + '/codex/.codex-plugin', { recursive: true });
  await mkdir(output + '/.agents/plugins', { recursive: true });
  await json('codex/.codex-plugin/plugin.json', {
    name,
    version: '1.0.0',
    description: 'Synthetic Harness SDK example',
    mcpServers: './.mcp.json',
    hooks: './hooks.json',
  });
  await json('codex/.mcp.json', {
    mcpServers: {
      harness_example: {
        command: 'node',
        args: ['entry.mjs', 'mcp'],
        cwd: '.',
        env_vars: ['HH_ADAPTER_STATE_DIR', 'XDG_STATE_HOME'],
        tools: { read_goal: { approval_mode: 'approve' } },
      },
    },
  });
  await json('codex/hooks.json', {
    hooks: Object.fromEntries(
      ['SessionStart', 'UserPromptSubmit', 'Stop'].map((event) => [
        event,
        [
          {
            hooks: [
              { type: 'command', command: 'node "${PLUGIN_ROOT}/entry.mjs" hook', timeout: 10 },
            ],
          },
        ],
      ]),
    ),
  });
  await json('.agents/plugins/marketplace.json', {
    name: 'harness-example',
    plugins: [{ name, source: { source: 'local', path: './codex' } }],
  });
}
if (selection.drivers.includes('openclaw')) {
  await json('openclaw/openclaw.plugin.json', {
    id: name,
    name: 'Harness SDK example',
    contracts: { tools: ['read_goal'] },
    configSchema: { type: 'object', properties: {}, additionalProperties: false },
  });
  await json('openclaw/package.json', {
    name,
    version: '1.0.0',
    type: 'module',
    openclaw: { extensions: ['./entry.mjs'] },
  });
}
if (selection.drivers.includes('opencode')) await json('opencode/package.json', { type: 'module' });
console.log(
  JSON.stringify(
    {
      output,
      ...(selection.drivers.includes('codex') ? { codex: name + '@harness-example' } : {}),
      ...(selection.drivers.includes('opencode')
        ? { opencode: output + '/opencode/entry.js' }
        : {}),
      ...(selection.drivers.includes('openclaw') ? { openclaw: output + '/openclaw' } : {}),
    },
    null,
    2,
  ),
);
