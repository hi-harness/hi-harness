import { mkdir } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { root } from '../dev/workspaces.mjs';
const [destination, identity, mode] = process.argv.slice(2);
if (
  process.platform !== 'darwin' ||
  !destination ||
  !identity ||
  (identity === '-' && mode !== '--development') ||
  (mode !== undefined && mode !== '--development')
)
  throw new Error(
    'Usage: keychain-helper.mjs <stable helper path> <Apple signing identity | - --development>',
  );
const output = resolve(destination);
await mkdir(dirname(output), { recursive: true, mode: 0o700 });
for (const [command, args] of [
  ['xcrun', ['swiftc', join(root, 'packages/credentials/native/Keychain.swift'), '-o', output]],
  [
    'codesign',
    [
      '--force',
      '--options',
      'runtime',
      '--identifier',
      'dev.hh.credentials.helper',
      '--sign',
      identity,
      output,
    ],
  ],
  ['codesign', ['--verify', '--strict', output]],
]) {
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.info(`Signed Keychain helper: ${output}`);
