import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cliFixture, cliName } from './cli-fixture.mjs';

export const codexTarget =
  process.platform === 'win32' ? 'x86_64-pc-windows-msvc' : 'aarch64-apple-darwin';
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
  for (const name of ['codex', 'codex-code-mode-host', 'codex-exec-server'])
    await writeFile(join(bin, cliName(name)), bytes, { mode: 0o700 });
  return join(bin, cliName('codex'));
}
