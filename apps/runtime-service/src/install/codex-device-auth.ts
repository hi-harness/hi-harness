import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import type { CodexDeviceAuthState, CodexLoginStatus } from '@hi-harness/contracts';
import { codexLoginStatus } from './codex.js';
import { killWindowsProcessTree, windowsShimCommand } from './environment.js';

type DiscoveredCodex = { command: string; args: string[]; version: string };

const ANSI_ESCAPE = /\u001B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\))/g;
const VERIFICATION_URL_PATTERN = /https:\/\/auth\.openai\.com\/[A-Za-z0-9/_?=&.%-]+/;
const DEVICE_CODE_PATTERN = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/;
const MAX_OUTPUT_CHARS = 32_768;
const INITIAL_WAIT_MS = 8_000;
const AUTH_TTL_MS = 15 * 60 * 1000;
const LOGOUT_TIMEOUT_MS = 15_000;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, '');
}

export function parseCodexDeviceAuthOutput(raw: string): {
  verificationUrl?: string;
  userCode?: string;
} {
  const clean = stripAnsi(raw);
  const urlMatch = clean.match(VERIFICATION_URL_PATTERN);
  let verificationUrl = urlMatch?.[0];
  if (verificationUrl) {
    verificationUrl = verificationUrl.replace(/[.,;:!?)'"]+$/, '');
    try {
      const parsed = new URL(verificationUrl);
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'auth.openai.com') {
        verificationUrl = undefined;
      }
    } catch {
      verificationUrl = undefined;
    }
  }
  const withoutUrls = clean.replace(/https?:\/\/\S+/g, ' ');
  let userCode: string | undefined;
  const lines = withoutUrls.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(DEVICE_CODE_PATTERN);
    if (match?.[1] && /[0-9]/.test(match[1])) {
      userCode = match[1];
      break;
    }
  }
  if (!userCode) {
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(DEVICE_CODE_PATTERN);
      if (match?.[1]) {
        userCode = match[1];
        break;
      }
    }
  }
  return {
    ...(verificationUrl ? { verificationUrl } : {}),
    ...(userCode ? { userCode } : {}),
  };
}

function terminateChild(child: ChildProcess, shell = false): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  const closed = new Promise<void>((resolve) => {
    const done = () => resolve();
    child.once('close', done);
    child.once('error', done);
  });
  let killed: Promise<void>;
  if (shell) {
    killed = killWindowsProcessTree(child);
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // Child already exited.
    }
    killed = Promise.resolve();
  }
  const force = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (shell) void killWindowsProcessTree(child);
    else {
      try {
        child.kill('SIGKILL');
      } catch {
        // Child already exited.
      }
    }
  }, 1_000);
  force.unref();
  return Promise.all([closed, killed]).then(() => {
    clearTimeout(force);
  });
}

function runCodexLogout(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  shell: boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args, 'logout'],
      {
        env,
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

export function createCodexDeviceAuthManager(options: {
  discover(): Promise<DiscoveredCodex | undefined>;
  codexHome?: () => string | undefined;
  invalidate?: () => Promise<void>;
  now?: () => number;
  initialWaitMs?: number;
  authTtlMs?: number;
  checkLoginStatus?: (command: string, home?: string, args?: string[]) => Promise<CodexLoginStatus>;
}) {
  const now = options.now ?? (() => Date.now());
  const initialWaitMs = options.initialWaitMs ?? INITIAL_WAIT_MS;
  const authTtlMs = options.authTtlMs ?? AUTH_TTL_MS;
  const checkLoginStatus = options.checkLoginStatus ?? codexLoginStatus;

  let state: CodexDeviceAuthState = { status: 'idle' };
  let generation = 0;
  let disposed = false;
  let starting: Promise<CodexDeviceAuthState> | undefined;
  let active:
    | {
        generation: number;
        child: ChildProcess;
        shell: boolean;
        timer: NodeJS.Timeout;
        cancelled: boolean;
        timedOut: boolean;
      }
    | undefined;

  function resolveHome(): string | undefined {
    const configured = options.codexHome?.()?.trim();
    if (configured) return configured;
    const fromEnv = process.env.CODEX_HOME?.trim();
    return fromEnv || undefined;
  }

  function snapshot(): CodexDeviceAuthState {
    return { ...state };
  }

  async function status(): Promise<CodexDeviceAuthState> {
    if (active || starting) return snapshot();
    const entry = await options.discover();
    const loginStatus = entry
      ? await checkLoginStatus(entry.command, resolveHome(), entry.args)
      : 'unknown';
    return { ...state, loginStatus };
  }

  async function start(): Promise<CodexDeviceAuthState> {
    if (disposed) return { status: 'cancelled' };
    if (starting) return starting;
    if (active && state.status === 'pending') {
      return snapshot();
    }
    const startGen = ++generation;
    const task = (async (): Promise<CodexDeviceAuthState> => {
      const entry = await options.discover();
      if (disposed || generation !== startGen) {
        return snapshot();
      }
      if (!entry) throw new Error('harness_cli_missing');
      const home = resolveHome();
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...(home ? { CODEX_HOME: home } : {}),
        NO_COLOR: '1',
      };
      const startedAtMs = now();
      const startedAt = new Date(startedAtMs).toISOString();
      const expiresAt = new Date(startedAtMs + authTtlMs).toISOString();
      state = { status: 'pending', startedAt, expiresAt };

      const shim = windowsShimCommand(entry.command);
      const child = spawn(shim.command, [...entry.args, 'login', '--device-auth'], {
        cwd: homedir(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        ...(shim.shell ? { shell: true } : {}),
      });

      let buffer = '';
      let settledReady = false;
      let resolveReady: (() => void) | undefined;
      const readyPromise = new Promise<void>((resolve) => {
        resolveReady = () => {
          if (settledReady) return;
          settledReady = true;
          resolve();
        };
      });

      const handle = {
        generation: startGen,
        child,
        shell: shim.shell,
        cancelled: false,
        timedOut: false,
        timer: setTimeout(() => {
          if (active !== handle) return;
          handle.timedOut = true;
          void terminateChild(child, shim.shell);
        }, authTtlMs),
      };
      handle.timer.unref();
      active = handle;

      const inspectChunk = (chunk: Buffer | string) => {
        if (active !== handle || generation !== startGen) return;
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (buffer.length < MAX_OUTPUT_CHARS) {
          buffer += text.slice(0, MAX_OUTPUT_CHARS - buffer.length);
        }
        const parsed = parseCodexDeviceAuthOutput(buffer);
        if (parsed.verificationUrl) state.verificationUrl = parsed.verificationUrl;
        if (parsed.userCode) state.userCode = parsed.userCode;
        if (state.verificationUrl && state.userCode) {
          resolveReady?.();
        }
      };

      child.stdout?.on('data', inspectChunk);
      child.stderr?.on('data', inspectChunk);

      child.once('error', () => {
        if (active !== handle) return;
        clearTimeout(handle.timer);
        active = undefined;
        if (!handle.cancelled && generation === startGen) {
          state = {
            status: 'failed',
            startedAt,
            error: 'codex_device_auth_start_failed',
          };
        }
        resolveReady?.();
      });

      child.once('close', (code) => {
        if (active !== handle) return;
        clearTimeout(handle.timer);
        active = undefined;
        if (handle.cancelled || generation !== startGen) {
          if (generation === startGen) state = { status: 'cancelled', startedAt };
          resolveReady?.();
          return;
        }
        if (handle.timedOut) {
          state = { status: 'failed', startedAt, error: 'codex_device_auth_expired' };
          resolveReady?.();
          return;
        }
        if (code === 0) {
          void (async () => {
            try {
              await options.invalidate?.();
            } catch {
              // Invalidation failure must not hide a completed login.
            }
            const loginStatus = await checkLoginStatus(entry.command, home, entry.args).catch(
              () => 'unknown' as const,
            );
            if (disposed || generation !== startGen) {
              resolveReady?.();
              return;
            }
            state = { status: 'completed', startedAt, loginStatus };
            resolveReady?.();
          })();
          return;
        }
        state = {
          status: 'failed',
          startedAt,
          ...(state.verificationUrl ? { verificationUrl: state.verificationUrl } : {}),
          ...(state.userCode ? { userCode: state.userCode } : {}),
          error: 'codex_device_auth_failed',
        };
        resolveReady?.();
      });

      const waitTimer = setTimeout(() => resolveReady?.(), initialWaitMs);
      waitTimer.unref();
      await readyPromise;
      clearTimeout(waitTimer);
      return snapshot();
    })();
    starting = task;
    try {
      return await task;
    } finally {
      if (starting === task) starting = undefined;
    }
  }

  async function cancel(): Promise<CodexDeviceAuthState> {
    generation += 1;
    const current = active;
    if (!current) {
      if (state.status === 'pending') state = { status: 'cancelled' };
      return snapshot();
    }
    current.cancelled = true;
    clearTimeout(current.timer);
    await terminateChild(current.child, current.shell);
    if (active === current) active = undefined;
    state = { status: 'cancelled', ...(state.startedAt ? { startedAt: state.startedAt } : {}) };
    return snapshot();
  }

  async function logout(): Promise<{ ok: true; loginStatus: CodexLoginStatus }> {
    await cancel();
    const logoutGen = ++generation;
    const entry = await options.discover();
    if (!entry) throw new Error('harness_cli_missing');
    const home = resolveHome();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(home ? { CODEX_HOME: home } : {}),
      NO_COLOR: '1',
    };
    const shim = windowsShimCommand(entry.command);
    try {
      await runCodexLogout(shim.command, entry.args, env, shim.shell);
    } catch {
      // `codex logout` may return non-zero if already signed out; verify via status below.
    }
    await options.invalidate?.();
    const loginStatus = await checkLoginStatus(entry.command, home, entry.args);
    if (!disposed && generation === logoutGen) {
      state = { status: 'idle', loginStatus };
    }
    if (loginStatus !== 'signedOut') throw new Error('codex_logout_failed');
    return { ok: true, loginStatus };
  }

  async function dispose(): Promise<void> {
    disposed = true;
    generation += 1;
    const current = active;
    if (!current) return;
    current.cancelled = true;
    clearTimeout(current.timer);
    active = undefined;
    await terminateChild(current.child, current.shell);
  }

  return { status, start, cancel, logout, dispose };
}
