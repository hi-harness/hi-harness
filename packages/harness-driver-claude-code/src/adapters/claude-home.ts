import { basename, dirname, join, resolve, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import type { ClaudeCodeOptions } from '../contract.js';

// Resolve existing parents before mkdir so a symlink cannot direct a new directory into native state.
async function canonicalHome(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(await canonicalHome(dirname(path)), basename(path));
  }
}

export class ClaudeHome {
  private temporaryHome?: Promise<string>;

  constructor(private readonly options: ClaudeCodeOptions) {}

  async prepare() {
    if (
      this.options.commandArgs?.some((arg) =>
        /^--(?:model|fallback-model|settings?|setting-sources|api-key|auth-token|config-dir|resume|continue|session-id|fork-session)(?:=|$)/.test(
          arg,
        ),
      )
    )
      throw new Error('Conflicting Claude Code arguments for custom provider');
    const managed =
      process.platform === 'darwin'
        ? '/Library/Application Support/ClaudeCode'
        : process.platform === 'win32'
          ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'ClaudeCode')
          : '/etc/claude-code';
    for (const name of ['managed-settings.json', 'managed-settings.d']) {
      try {
        await stat(join(managed, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      throw new Error('Cannot isolate Claude Code from managed settings');
    }
    const directory = this.options.customConfigDir;
    if (!directory) {
      this.temporaryHome ??= mkdtemp(join(tmpdir(), 'hh-claude-'));
      return this.temporaryHome;
    }
    const env = this.options.env ?? process.env;
    const userHome = env.HOME || env.USERPROFILE || homedir();
    const protectedHomes = [
      join(homedir(), '.claude'),
      join(userHome, '.claude'),
      env.CLAUDE_CONFIG_DIR,
      process.env.CLAUDE_CONFIG_DIR,
    ];
    const check = (path: string) => {
      if (path === resolve(userHome) || path === homedir())
        throw new Error('Claude Code customConfigDir must be separate from the native home');
      for (const home of protectedHomes)
        if (home && (path === resolve(home) || path.startsWith(resolve(home) + sep)))
          throw new Error('Claude Code customConfigDir must be separate from the native home');
    };
    check(resolve(directory));
    const canonical = await canonicalHome(resolve(directory));
    check(canonical);
    await mkdir(canonical, { recursive: true, mode: 0o700 });
    const path = await realpath(directory);
    check(path);
    return path;
  }

  async dispose() {
    if (this.temporaryHome) await rm(await this.temporaryHome, { recursive: true, force: true });
  }
}
