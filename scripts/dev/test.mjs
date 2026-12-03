// Discover source tests so deleted TypeScript cases cannot run from an old dist directory.
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { dirname, sep } from 'node:path';
import { root } from './workspaces.mjs';

const layers = ['unit', 'integration', 'e2e', 'platform'];
const requested = process.argv.slice(2);
if (!requested.length || requested.some((layer) => !layers.includes(layer))) {
  throw Error('Select test layers: ' + layers.join(', '));
}

const sources = globSync(
  [
    'tests/**/*.test.mjs',
    '{packages,apps,distributions}/*/tests/**/*.test.mjs',
    'plugins/**/tests/**/*.test.mjs',
    'apps/desktop/src/renderer/**/*.test.{ts,tsx}',
    'scripts/*/*.test.mjs',
    'scripts/*/test_*.py',
    'packages/*/{builtin,skills}/*/scripts/test_*.py',
  ],
  { cwd: root, exclude: ['**/node_modules/**', '**/dist/**'] },
)
  .map((file) => file.split(sep).join('/'))
  .sort();
const files = Object.fromEntries(layers.map((layer) => [layer, []]));
const python = Object.fromEntries(layers.map((layer) => [layer, new Set()]));
for (const file of sources) {
  if (file.endsWith('.py')) {
    const layer = file.match(/\/test_(unit|integration)_/)?.[1];
    if (!layer) throw Error('Missing Python test layer: ' + file);
    python[layer].add(dirname(file));
    continue;
  }
  const suffix = file.match(/\.(unit|integration|e2e|platform|native)\.test\./)?.[1];
  if (!suffix) throw Error('Missing test layer: ' + file);
  const entry = file
    .replace(/^apps\/desktop\/src\//, 'apps/desktop/dist/')
    .replace(/\.tsx?$/, '.js');
  files[suffix === 'native' ? 'platform' : suffix].push(entry);
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

for (const layer of requested) {
  if (!files[layer].length) throw Error('No JavaScript tests in layer: ' + layer);
  console.log('Running ' + layer + ' tests');
  if (layer === 'platform' && process.platform === 'win32') {
    run('dotnet', ['build', 'apps/desktop/native-windows/HH.Desktop.Windows', '-c', 'Release']);
  }
  const bootstrap = [
    '--import',
    layer === 'unit' ? './scripts/dev/renderer-test-css.mjs' : './scripts/dev/distribution.mjs',
  ];
  run(process.execPath, [...bootstrap, '--test', '--test-concurrency=2', ...files[layer]]);
  for (const directory of python[layer]) {
    run(process.platform === 'win32' ? 'python' : 'python3', [
      '-m',
      'unittest',
      'discover',
      '-s',
      directory,
      '-p',
      'test_' + layer + '_*.py',
    ]);
  }
}
