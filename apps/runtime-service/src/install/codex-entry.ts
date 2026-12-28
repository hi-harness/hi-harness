import { isLocalExecutableFile } from '@hi-harness/fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { localHarnessEnvironment } from '../launch/environment.js';

export type CodexCommand = {
  command?: string;
  commandArgs?: readonly string[];
  searchPath?: string;
  cwd?: string;
};
type Entry = { command: string; args: string[]; version?: string };

export function managedCodexArgs(entry: Entry, profile: CodexCommand) {
  const args = [...entry.args, ...(profile.commandArgs ?? [])];
  if (entry.command.endsWith('/CodexCLI.app/Contents/MacOS/codex') && !args.includes('--no-daemon'))
    args.push('--no-daemon');
  return args;
}

// Only server-side profile configuration supplies commands, never the request body.
export async function codexAccountEntry(
  profile: CodexCommand,
  discover: () => Promise<Entry | undefined>,
): Promise<Entry | undefined> {
  const command = profile.command;
  if (!command || command === 'codex') {
    const entry = await discover();
    return entry && { ...entry, args: managedCodexArgs(entry, profile) };
  }
  // Account operations must not pass profile arguments through cmd.exe.
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) return undefined;
  const args = [...(profile.commandArgs ?? [])];
  if (isAbsolute(command))
    return (await isLocalExecutableFile(command)) ? { command, args } : undefined;
  // Config-relative commands should already be absolute. Never look them up on PATH.
  if (command.includes('/') || command.includes('\\')) return undefined;
  const env = await localHarnessEnvironment(
    profile.searchPath === undefined ? process.env : { ...process.env, PATH: profile.searchPath },
  );
  const name =
    process.platform === 'win32' && !/\.exe$/i.test(command) ? command + '.exe' : command;
  for (const dir of (env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    const path = join(dir, name);
    if (await isLocalExecutableFile(path)) return { command: path, args };
  }
  return undefined;
}
