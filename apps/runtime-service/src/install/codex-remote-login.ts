import { codexAccountEntry, type CodexCommand } from './codex-entry.js';
import { createBrowserLogin, lockCodexLogin } from './codex-oauth-login.js';
import { execFile } from 'node:child_process';
import type { CodexLoginStatus, CodexOAuthRequest, CodexOAuthResult } from '@hi-harness/contracts';
import { codexLoginStatus } from './codex.js';
import { windowsShimCommand } from './environment.js';

type DiscoveredCodex = { command: string; args: string[]; version: string };

const AUTH_TTL_MS = 15 * 60 * 1000;
const LOGOUT_TIMEOUT_MS = 15_000;

function runCodexLogout(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  shell: boolean,
  cwd?: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args, 'logout'],
      {
        env,
        cwd,
        timeout: LOGOUT_TIMEOUT_MS,
        maxBuffer: 32_768,
        windowsHide: true,
        ...(shell ? { shell: true } : {}),
      },
      (error) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

export function createCodexRemoteLogin(options: {
  discover(): Promise<DiscoveredCodex | undefined>;
  codexHome?: () => string | undefined;
  invalidate?: () => Promise<void>;
  authTtlMs?: number;
  checkLoginStatus?: (
    command: string,
    home?: string,
    args?: string[],
    cwd?: string,
  ) => Promise<CodexLoginStatus>;
}) {
  const authTtlMs = options.authTtlMs ?? AUTH_TTL_MS;
  const checkLoginStatus = options.checkLoginStatus ?? codexLoginStatus;

  let loggingOut = false;
  const browser = createBrowserLogin({
    discover: options.discover,
    invalidate: options.invalidate,
    check: checkLoginStatus,
    ttl: authTtlMs,
  });
  async function oauth(
    input: CodexOAuthRequest,
    owner: string,
    home = resolveHome(),
    profileId?: string,
    cli: CodexCommand = {},
  ): Promise<CodexOAuthResult> {
    if (disposed || loggingOut) return { phase: 'failed', error: 'busy' };
    return browser.run(input, owner, home, profileId, cli);
  }
  let disposed = false;
  function resolveHome(): string | undefined {
    const configured = options.codexHome?.()?.trim();
    if (configured) return configured;
    const fromEnv = process.env.CODEX_HOME?.trim();
    return fromEnv || undefined;
  }

  async function logout(
    home = resolveHome(),
    cli: CodexCommand = {},
  ): Promise<{ ok: true; loginStatus: CodexLoginStatus }> {
    if (disposed || browser.active() || loggingOut) throw new Error('codex_oauth_busy');
    loggingOut = true;
    try {
      const entry = await codexAccountEntry(cli, options.discover);
      if (!entry) throw new Error('harness_cli_missing');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...(home ? { CODEX_HOME: home } : {}),
        NO_COLOR: '1',
      };
      const shim = windowsShimCommand(entry.command);
      const release = await lockCodexLogin(home);
      try {
        await runCodexLogout(shim.command, entry.args, env, shim.shell, cli.cwd);
      } catch {
        // `codex logout` may return non-zero if already signed out; verify via status below.
      } finally {
        await release();
      }
      await options.invalidate?.();
      const loginStatus = await checkLoginStatus(entry.command, home, entry.args, cli.cwd);
      if (loginStatus !== 'signedOut') throw new Error('codex_logout_failed');
      return { ok: true, loginStatus };
    } finally {
      loggingOut = false;
    }
  }

  async function dispose(): Promise<void> {
    disposed = true;
    await browser.dispose();
  }
  return { oauth, logout, dispose };
}
