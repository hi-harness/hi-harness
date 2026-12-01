import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileModifiedAt, isLocalExecutableFile } from '@hh/fs';

const exec = promisify(execFile);

export async function findHarnessTool(directory: string, kind: 'openclaw' | 'opencode') {
  if (process.platform === 'win32') {
    // npm 的 .cmd 包装器依赖命令解释器。使用安装包的实际入口并直接传递参数。
    for (const dir of new Set((process.env.PATH ?? '').split(delimiter).filter(isAbsolute))) {
      const exe = join(dir, kind + '.exe');
      if (await isLocalExecutableFile(exe)) return { command: exe, args: [] };
      if (kind === 'openclaw') {
        const entry = join(dir, 'node_modules', 'openclaw', 'openclaw.mjs');
        if (await isLocalExecutableFile(entry)) return { command: process.execPath, args: [entry] };
      }
    }
    return;
  }
  const binaries = join(directory, 'harnesses', 'tools');
  const openClaw = join(binaries, 'openclaw-2026.10.9');
  const managed =
    kind === 'opencode'
      ? { command: join(binaries, 'opencode-1.19.5/bin/opencode'), args: [] }
      : {
          command: join(openClaw, 'node-v24.22.1-darwin-arm64/bin/node'),
          args: [join(openClaw, 'node_modules/openclaw/openclaw.mjs')],
        };
  if (
    (await isLocalExecutableFile(managed.command)) &&
    (await Promise.all(managed.args.map(fileModifiedAt))).every(Boolean)
  )
    return managed;

  const home = homedir();
  const paths = [
    ...(process.env.PATH ?? '').split(delimiter),
    join(home, 'Library/pnpm'),
    join(home, '.local/bin'),
    join(home, '.bun/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(isAbsolute);
  for (const dir of new Set(paths)) {
    const command = join(dir, kind);
    if (await isLocalExecutableFile(command)) return { command, args: [] };
  }
  // Shell-managed installations are discovered only when this harness is requested.
  if (process.platform !== 'darwin') return;
  try {
    const { stdout } = await exec('/bin/zsh', ['-lic', 'command -v ' + kind], {
      timeout: 5_000,
      maxBuffer: 16_384,
    });
    const command = stdout.trim().split('\n').at(-1);
    if (command && isAbsolute(command) && (await isLocalExecutableFile(command))) {
      return { command, args: [] };
    }
  } catch {
    // The shell is an optional source for local executables.
  }
}
