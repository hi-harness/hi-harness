import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cliFixture, cliName } from './cli-fixture.mjs';

export const codexTarget =
  (process.arch === 'arm64' ? 'aarch64' : 'x86_64') +
  { win32: '-pc-windows-msvc', linux: '-unknown-linux-musl', darwin: '-apple-darwin' }[
    process.platform
  ];
export const systemTool = (name) =>
  process.platform === 'win32'
    ? join(process.env.SystemRoot, 'System32', name + '.exe')
    : '/usr/bin/' + name;

export async function writeCodexBinaries(
  bin,
  version,
  source = `console.log('codex-cli ${version}')`,
) {
  await mkdir(bin, { recursive: true });
  const bytes = await cliFixture(source);
  for (const name of ['codex', 'codex-code-mode-host'])
    await writeFile(join(bin, cliName(name)), bytes, { mode: 0o700 });
  return join(bin, cliName('codex'));
}
