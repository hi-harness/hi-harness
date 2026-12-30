import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pluginPackageSpec } from '@hi-harness/contracts';
import { createPrivateDirectory, writePrivateTextFile } from '@hi-harness/fs';
import { pluginRuntimeApiVersion } from './runtime-compatibility.js';

const version = '0.1.0';

// Plain ESM keeps both the development directory and the packed tarball usable offline.
function entry(id: string) {
  return `export default {
  manifest: {
    id: '${id}',
    name: '${id}',
    description: 'Display a greeting from the plugin configuration.',
    localization: {
      defaultLocale: 'en',
      translations: { 'zh-CN': { description: '显示插件配置中的问候语。' } },
    },
    kind: 'extension',
    version: '${version}',
    contractVersion: 1,
    implementation: 'experimental',
    capabilities: ['http:register'],
  },
  async create(api) {
    const message = api.config.message;
    api.http.register({
      method: 'GET',
      path: '/greeting',
      async handle() {
        return { body: { message: typeof message === 'string' ? message.trim() : '' } };
      },
    });
  },
};
`;
}

const ui = `export function mount(element, context) {
  const zh = context.locale === 'zh-CN';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.textContent = zh ? '刷新问候语' : 'Refresh greeting';

  async function load() {
    refresh.disabled = true;
    try {
      const { message } = await context.client.request('GET', '/greeting');
      status.textContent = message || (zh ? '你好！' : 'Hello!');
    } catch {
      status.textContent = zh ? '读取失败，请重试。' : 'Could not load the greeting. Try again.';
    } finally {
      refresh.disabled = false;
    }
  }

  element.append(status, refresh);
  refresh.onclick = load;
  void load();
  return { unmount() { status.remove(); refresh.remove(); } };
}
`;

const build = `import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
for (const file of pkg.hhPlugin.ui.files) {
  file.sha256 = createHash('sha256').update(await readFile('ui/' + file.path)).digest('hex');
}
await writeFile('package.json', JSON.stringify(pkg, null, 2) + '\\n');
`;

const test = `import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import plugin from './index.js';

test('package and manifest versions match', async () => {
  const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
  assert.equal(plugin.manifest.version, pkg.version);
});

test('the settings page receives the configured greeting', async () => {
  let route;
  await plugin.create({
    config: { message: 'Hello from my extension' },
    http: { register(value) { route = value; } },
  });
  assert.equal(route.method, 'GET');
  assert.equal(route.path, '/greeting');
  assert.equal((await route.handle()).body.message, 'Hello from my extension');
});
`;

const guide = `A self-contained hi harness extension. Use Node.js 22.19 or later.

1. Run \`npm test\` and \`hh plugin validate .\`. No dependency install is required.
2. From the hi harness checkout run \`pnpm dev --local-plugin /absolute/path/to/this/project\`.
3. Open **Settings → Plugins**, disable the extension, save \`{"message":"Welcome!"}\`
   in its configuration and enable it. Open its page in Settings to see your message.
4. Edit \`index.js\` for the Runtime handler and \`ui/index.js\` for the desktop page.
   After editing UI assets run \`npm run build\` to refresh their SHA-256 digests.
5. Keep the versions in \`package.json\` and \`index.js\` identical. Run \`npm pack\`
   and check the resulting archive with \`hh plugin validate <filename.tgz>\`.

The page receives only the greeting. Keep credentials out of this configuration.
`;

/** Create a single new project directory in the caller's working directory. */
export async function createPluginProject(name: string) {
  const id = name.slice(name.lastIndexOf('/') + 1);
  if (pluginPackageSpec(name)?.name !== name || !/^[a-z][a-z0-9-]{0,63}$/.test(id))
    throw new Error(
      'Expected an optional npm scope and a plugin ID of 1–64 lowercase letters, digits or hyphens, starting with a letter',
    );
  const directory = resolve(id);
  const pkg = {
    name,
    version,
    type: 'module',
    files: ['index.js', 'ui'],
    scripts: { build: 'node build.mjs', test: 'node --test' },
    hhPlugin: {
      kind: 'extension',
      entry: 'index.js',
      runtimeApi: '^' + pluginRuntimeApiVersion,
      ui: {
        contractVersion: 1,
        defaultLocale: 'en',
        entries: { desktop: 'index.js' },
        contributions: [
          {
            id,
            kind: 'page',
            target: 'app.navigation',
            mode: 'append',
            label: id,
            icon: 'puzzle',
          },
        ],
        files: [{ path: 'index.js', sha256: createHash('sha256').update(ui).digest('hex') }],
      },
    },
  };

  await createPrivateDirectory(directory, { exclusive: true });
  for (const [path, text] of Object.entries({
    'index.js': entry(id),
    'ui/index.js': ui,
    'build.mjs': build,
    'plugin.test.js': test,
    'README.md': '# ' + name + '\n\n' + guide,
    'package.json': JSON.stringify(pkg, null, 2) + '\n',
  }))
    await writePrivateTextFile(join(directory, path), text);
  return { name, pluginId: id, version, directory };
}
