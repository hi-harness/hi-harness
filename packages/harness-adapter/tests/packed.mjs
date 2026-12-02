// Install the built Adapter as an independent consumer, then exercise native protocols in the workspace.
import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const tests = dirname(fileURLToPath(import.meta.url));
const repository = resolve(tests, '../../..');
const nativeTests = (await readdir(tests)).filter((name) => name.endsWith('.native.test.mjs'));
const acceptance = spawnSync(process.execPath, ['scripts/dev/harness-build-acceptance.mjs'], {
  cwd: repository,
  stdio: 'inherit',
});
if (acceptance.error) throw acceptance.error;
if (acceptance.status !== 0) process.exit(acceptance.status ?? 1);

const native = spawnSync(
  process.execPath,
  [
    '--test',
    '--test-concurrency=1',
    ...[...nativeTests, 'examples.integration.test.mjs'].map((name) => join(tests, name)),
  ],
  {
    cwd: dirname(tests),
    env: { ...process.env, HH_NATIVE_CODEX: '1', HH_NATIVE_OPENCODE: '1', HH_NATIVE_OPENCLAW: '1' },
    stdio: 'inherit',
  },
);
if (native.error) throw native.error;
process.exitCode = native.status ?? 1;
