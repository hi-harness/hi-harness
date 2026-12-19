import { z } from 'zod';
import { checkPluginRuntimeApi } from '@hi-harness/plugin-sdk';
import { readLocalCodexLogin } from '@hi-harness/credentials';
import {
  installableHarnessKinds,
  pluginPackageSpec,
  isInstallableHarnessKind,
  type CodexInstallationStatus,
  type HarnessInstallationStatus,
  type HarnessInstallProgress,
  type HarnessInstallStage,
  type InstallableHarnessKind,
} from '@hi-harness/contracts';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { devNull, homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import {
  createPrivateFile,
  hashLocalFile,
  localFileRevision,
  prepareFilePath,
  readLocalConfigText,
  removePrivateFile,
  updatePrivateTextFile,
  withPrivateTempDirectory,
  installPrivateDirectory,
  isLocalExecutableFile,
  resolveLocalExecutableFile,
  isLocalRegularFile,
  isPrivateTempDirectoryError,
  listDirectories,
} from '@hi-harness/fs';
import { createHarness, selectedHarnesses } from '@hi-harness/harness-adapter';
import {
  managedCodexEntries,
  releaseForStatus,
  codexLoginStatus,
  needsUpdate,
  validateCodexUpdate,
  distributionCodex,
  distributionPolicy,
  findWindowsCodex,
  usableCodexVersion,
  versionForStatus,
  selectCodexRelease,
  supported,
  systemTool,
} from './codex.js';
import { antigravityRelease, antigravityCliVersion } from './antigravity.js';
import { installEnvironment, shellArgument } from './environment.js';
import { createNpmBootstrap, type NpmBootstrapOptions } from './npm-bootstrap.js';
import type { RuntimeLaunchInput } from '../launch/control.js';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const platform = (windows ? 'windows' : process.platform) + '-' + process.arch;
/** Identify both the executable and the installed script behind a Node launcher. */
export async function acpEntryIdentity(
  entry: { command: string; args: readonly string[]; version: string } | undefined,
) {
  if (!entry) return null;
  const files = [entry.command, ...entry.args.filter(isAbsolute)];
  const revisions = await Promise.all(files.map(localFileRevision));
  return JSON.stringify([entry.command, entry.args, entry.version, revisions]);
}

export type InstallKind = InstallableHarnessKind;
// Keep the original four installable statuses while including optional drivers selected by the distribution.
export const harnessKinds = installableHarnessKinds.filter(
  (kind) =>
    (kind !== 'dsh' && kind !== 'antigravity' && kind !== 'claude-code' && kind !== 'gemini') ||
    selectedHarnesses().includes(kind),
);
type ManagedInstallKind = Exclude<InstallKind, 'codex'>;
type Entry = { command: string; args: string[] };
export function claudeCodeLoginCommand(entry: Entry) {
  const command = [entry.command, ...entry.args].map(shellArgument).join(' ');
  return (windows ? '& ' : '') + command + ' auth login';
}

const direct = (command: string): Entry => ({ command, args: [] });
const executableNames = (kind: InstallKind): readonly string[] =>
  kind === 'antigravity'
    ? ['agy', 'antigravity']
    : kind === 'claude-code'
      ? ['claude']
      : kind === 'opencode'
        ? ['opencode', 'opencode2']
        : [kind];
const versions: Record<ManagedInstallKind, string> = {
  dsh: '0.2.2-rc.5',
  pi: '1.5.2',
  // Resolve the newest stable 2.x release only when an installation is requested.
  opencode: '2.x',
  'claude-code': '2.1.348',
  openclaw: '2026.10.9',
  antigravity: antigravityCliVersion,
  gemini: '0.73.0',
};
const piHashes: Record<string, string> = {
  'darwin-arm64': '56b5e194d485ced555667b8ba3276157a8272e9ecde9e001e428af80985bdd9b',
  'darwin-x64': 'f997a088613514ac97d913aeea7642094d84fe6d46854ff7e64e2c12e536dc50',
  'linux-arm64': '42805cd5615952fcbbfc9c56b04f8feb84395134952e169a6cdc8d7676975666',
  'linux-x64': '811c6f2c9e7aaee252b5404252e556fb713aa209c1f7f924226aa77d4ef70cb5',
  'windows-arm64': 'e83404bc5a6003ac950683edd9b6cf499dac91ec890d8439a8c32528de534a77',
  'windows-x64': 'e6adb8cb8c84eca14391ad24b363de9d2be98a89ca3ba3fdee1fa4de32b7f2e8',
};

const openCodePackage = '@opencode/cli';
const claudeCodePackage = '@anthropic-ai/claude-code';
// The npm package links its platform binary at bin/claude.exe on Unix as well as Windows.
function claudeCodeEntry(root: string) {
  return direct(join(root, 'node_modules', claudeCodePackage, 'bin', 'claude.exe'));
}

function openCodeEntry(root: string, name = openCodePackage) {
  return direct(join(root, 'node_modules', name, 'bin', 'opencode.exe'));
}

function* executableEntries(dir: string, name: string) {
  yield direct(join(dir, windows ? name + '.exe' : name));
  if (windows && name === 'claude') yield claudeCodeEntry(dir);
  if (windows && name === 'opencode') {
    // npm may only expose a .cmd shim. Probe its native executable directly.
    yield openCodeEntry(dir);
    yield openCodeEntry(dir, 'opencode-ai');
  }
}

function managedEntry(kind: ManagedInstallKind, root: string): Entry {
  if (kind === 'antigravity') return direct(join(root, windows ? 'agy.exe' : 'antigravity'));
  if (kind === 'pi') return direct(join(root, 'pi', windows ? 'pi.exe' : 'pi'));
  if (kind === 'opencode') return openCodeEntry(root);
  if (kind === 'claude-code') return claudeCodeEntry(root);
  const script =
    kind === 'dsh'
      ? '@deepseek-ai/dsh/lib/bin.js'
      : kind === 'gemini'
        ? '@google/gemini-cli/bundle/gemini.js'
        : 'openclaw/openclaw.mjs';
  return {
    command: join(root, 'runtime', 'node_modules', 'node', 'bin', windows ? 'node.exe' : 'node'),
    args: [join(root, 'node_modules', script)],
  };
}

const DEFAULT_INSTALL_STALL_TIMEOUT_MS = 4 * 60_000;
const INSTALL_MAX_TIMEOUT_MS = 15 * 60_000;

interface InstallRunContext {
  signal?: AbortSignal;
  stallTimeoutMs?: number;
  onStage?: (stage: HarnessInstallStage) => void;
  onProgress?: (receivedBytes: number, totalBytes?: number) => void;
  bootstrap?: (scratch: string, options?: NpmBootstrapOptions) => Promise<string>;
}

function terminateProcessTree(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (windows && child.pid) {
    const killer = spawn(
      join(process.env.SystemRoot!, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore' },
    );
    killer.unref();
    killer.on('error', () => {
      try {
        child.kill();
      } catch {}
    });
    killer.on('close', (code) => {
      if (code !== 0 && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill();
        } catch {}
      }
    });
    return;
  }
  if (child.pid) {
    const pid = child.pid;
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    const force = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    }, 1_000);
    force.unref();
    return;
  }
  try {
    child.kill();
  } catch {}
}

async function runInstallProcess(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    stallTimeoutMs?: number;
    maxTimeoutMs?: number;
    onStdout?: (chunk: Buffer) => void | Promise<void>;
  },
): Promise<void> {
  if (options.signal?.aborted) throw new Error('harness_install_cancelled');
  const child = spawn(command, args, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: options.env,
    detached: !windows,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let abortReason: 'harness_install_cancelled' | 'harness_install_timed_out' | undefined;
  let streamError: unknown;
  let closeGrace: ReturnType<typeof setTimeout> | undefined;
  let resolveClosed!: (result: { code: number | null; error?: Error }) => void;
  const closed = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    resolveClosed = resolve;
  });
  child.once('error', (error) => resolveClosed({ code: null, error }));
  child.once('close', (code) => resolveClosed({ code }));

  const stop = (reason: 'harness_install_cancelled' | 'harness_install_timed_out') => {
    if (abortReason) return;
    abortReason = reason;
    terminateProcessTree(child);
    closeGrace = setTimeout(() => resolveClosed({ code: null }), 5_000);
    closeGrace.unref();
  };

  const stallMs = options.stallTimeoutMs ?? DEFAULT_INSTALL_STALL_TIMEOUT_MS;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const resetStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    if (stallMs > 0) {
      stallTimer = setTimeout(() => stop('harness_install_timed_out'), stallMs);
      stallTimer.unref();
    }
  };
  resetStall();
  const maxTimer = setTimeout(
    () => stop('harness_install_timed_out'),
    options.maxTimeoutMs ?? INSTALL_MAX_TIMEOUT_MS,
  );
  maxTimer.unref();
  const onAbort = () => stop('harness_install_cancelled');
  options.signal?.addEventListener('abort', onAbort, { once: true });

  child.stderr.on('data', resetStall);
  const stdoutTask = options.onStdout
    ? (async () => {
        try {
          for await (const chunk of child.stdout) {
            resetStall();
            await options.onStdout!(chunk as Buffer);
          }
        } catch (error) {
          streamError = error;
          terminateProcessTree(child);
        }
      })()
    : (child.stdout.on('data', resetStall), Promise.resolve());

  try {
    const [, result] = await Promise.all([stdoutTask, closed]);
    if (abortReason) throw new Error(abortReason);
    if (streamError) throw streamError;
    if (result.error) throw result.error;
    if (result.code !== 0)
      throw Object.assign(new Error(`${command} exited with ${result.code}`), {
        code: result.code,
      });
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    clearTimeout(maxTimer);
    if (closeGrace) clearTimeout(closeGrace);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

function parseFinalContentLength(headers: string): number | undefined {
  const finalBlock = headers
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => /^HTTP\/[\d.]+\s+\d{3}\b/i.test(block))
    .at(-1);
  if (!finalBlock) return undefined;
  const match = /^content-length:\s*(\d+)\s*$/im.exec(finalBlock);
  const value = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function parseFinalHttpStatus(headers: string): number | undefined {
  let status: number | undefined;
  for (const match of headers.matchAll(/^HTTP\/[\d.]+\s+(\d{3})\b/gim)) {
    status = Number(match[1]);
  }
  return status;
}

const RETRYABLE_CURL_CODES = new Set([6, 7, 18, 28, 35, 52, 55, 56, 92]);
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

async function isRetryableDownloadError(error: unknown, headerFile: string): Promise<boolean> {
  if (error instanceof Error) {
    if (
      error.message === 'harness_install_cancelled' ||
      error.message === 'harness_install_timed_out' ||
      error.message === 'harness_install_download_too_large'
    )
      return false;
  }
  const code = Number((error as { code?: unknown })?.code);
  if (RETRYABLE_CURL_CODES.has(code)) return true;
  if (code === 22) {
    const headers = await readLocalConfigText(headerFile, {
      optional: true,
      maxBytes: 32_768,
    }).catch(() => undefined);
    const status = headers ? parseFinalHttpStatus(headers) : undefined;
    return status !== undefined && RETRYABLE_HTTP_STATUSES.has(status);
  }
  return false;
}

const curlDownload = [
  '--disable',
  '--fail',
  '--silent',
  '--show-error',
  '--location',
  '--proto',
  '=https',
  '--proto-redir',
  '=https',
  '--connect-timeout',
  '15',
];

interface DownloadSink {
  write(chunk: Buffer): void | Promise<void>;
  close?(): Promise<void>;
  discard?(): Promise<void>;
}

async function downloadWithProgress(
  url: string,
  scratch: string,
  openSink: () => Promise<DownloadSink>,
  options: {
    signal?: AbortSignal;
    stallTimeoutMs?: number;
    maxTimeoutMs?: number;
    maxRetries?: number;
    retryDelayMs?: number;
    curlCommand?: string;
    onProgress?: (receivedBytes: number, totalBytes?: number) => void;
  } = {},
) {
  const maxRetries = options.maxRetries ?? 2;
  const retryDelayMs = options.retryDelayMs ?? 250;
  const maxSeconds = Math.max(1, Math.floor((options.maxTimeoutMs ?? 600_000) / 1_000));
  const curl = options.curlCommand ?? systemTool('curl');

  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0) options.onProgress?.(0, undefined);
    const headerFile = join(
      scratch,
      'download-' + Math.random().toString(36).slice(2) + '.headers',
    );
    const sink = await openSink();
    let receivedBytes = 0;
    let totalBytes: number | undefined;
    let headerRead = false;
    let lastEmit = 0;
    try {
      await runInstallProcess(
        curl,
        [...curlDownload, '--dump-header', headerFile, '--max-time', String(maxSeconds), url],
        {
          env: installEnvironment(scratch),
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.stallTimeoutMs === undefined
            ? {}
            : { stallTimeoutMs: options.stallTimeoutMs }),
          ...(options.maxTimeoutMs === undefined ? {} : { maxTimeoutMs: options.maxTimeoutMs }),
          onStdout: async (chunk) => {
            if (!headerRead) {
              headerRead = true;
              const headers = await readLocalConfigText(headerFile, {
                optional: true,
                maxBytes: 32_768,
              }).catch(() => undefined);
              if (headers) totalBytes = parseFinalContentLength(headers);
            }
            await sink.write(chunk);
            receivedBytes += chunk.length;
            const now = performance.now();
            if (options.onProgress && now - lastEmit >= 150) {
              options.onProgress(receivedBytes, totalBytes);
              lastEmit = now;
            }
          },
        },
      );
      await sink.close?.();
      await removePrivateFile(headerFile).catch(() => {});
      options.onProgress?.(receivedBytes, totalBytes);
      return;
    } catch (error) {
      await sink.close?.().catch(() => {});
      await sink.discard?.().catch(() => {});
      const retryable =
        attempt < maxRetries &&
        !options.signal?.aborted &&
        (await isRetryableDownloadError(error, headerFile));
      await removePrivateFile(headerFile).catch(() => {});
      if (!retryable) throw error;
      try {
        await delay(retryDelayMs * (attempt + 1), undefined, {
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } catch {
        throw new Error('harness_install_cancelled');
      }
    }
  }
}

export async function fetchArchive(
  url: string,
  archive: string,
  scratch: string,
  hash: string,
  algorithm: 'sha256' | 'sha512',
  encoding: 'hex' | 'base64' = algorithm === 'sha256' ? 'hex' : 'base64',
  context: InstallRunContext & { curlCommand?: string; retryDelayMs?: number } = {},
) {
  context.onStage?.('downloading');
  await downloadWithProgress(
    url,
    scratch,
    async () => {
      await removePrivateFile(archive);
      const file = await createPrivateFile(archive);
      return {
        write: (chunk) => file.writeFile(chunk),
        close: () => file.close(),
        discard: () => removePrivateFile(archive),
      };
    },
    {
      ...(context.signal ? { signal: context.signal } : {}),
      ...(context.stallTimeoutMs === undefined ? {} : { stallTimeoutMs: context.stallTimeoutMs }),
      ...(context.curlCommand ? { curlCommand: context.curlCommand } : {}),
      ...(context.retryDelayMs === undefined ? {} : { retryDelayMs: context.retryDelayMs }),
      maxTimeoutMs: 600_000,
      ...(context.onProgress ? { onProgress: context.onProgress } : {}),
    },
  );
  if ((await hashLocalFile(archive, algorithm, encoding)) !== hash)
    throw new Error('harness_install_integrity');
}

const bootstrapNpm = createNpmBootstrap(
  'BBZoU926FCypj4b7V7ElinxsWcy4Kss88UG3ejFYmKyq7Uc5XnT34Me2nEhgCOaL5qY4HvGu5aI92C4OYd7NaA==',
  async (scratch, options) => {
    let chunks: Buffer[] = [];
    let size = 0;
    await downloadWithProgress(
      'https://registry.npmjs.org/npm/-/npm-11.9.0.tgz',
      scratch,
      async () => {
        chunks = [];
        size = 0;
        return {
          write: (chunk) => {
            size += chunk.length;
            if (size > 8 * 1024 * 1024) throw new Error('harness_install_download_too_large');
            chunks.push(chunk);
          },
        };
      },
      {
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.onProgress ? { onProgress: options.onProgress } : {}),
        maxTimeoutMs: 90_000,
      },
    );
    return Buffer.concat(chunks);
  },
);

async function npmInstaller(scratch: string, local?: string, context: InstallRunContext = {}) {
  let npm = local;
  if (!npm) {
    context.onStage?.('downloading');
    npm = await (context.bootstrap ?? bootstrapNpm)(scratch, {
      ...(context.signal ? { signal: context.signal } : {}),
      ...(context.onProgress ? { onProgress: context.onProgress } : {}),
    });
  }
  async function installWith(node: string, prefix: string, packages: string[]) {
    context.onStage?.('installing');
    await runInstallProcess(
      node,
      [
        npm!,
        'install',
        '--no-audit',
        '--no-fund',
        '--loglevel=http',
        '--prefix',
        prefix,
        ...packages,
      ],
      {
        cwd: scratch,
        env: {
          ...installEnvironment(scratch),
          PATH: dirname(node) + delimiter + (process.env.PATH ?? ''),
          npm_config_userconfig: devNull,
          npm_config_globalconfig: join(scratch, 'npm-global-config'),
          npm_config_cache: join(scratch, 'npm-cache'),
        },
        ...(context.signal ? { signal: context.signal } : {}),
        ...(context.stallTimeoutMs === undefined ? {} : { stallTimeoutMs: context.stallTimeoutMs }),
        maxTimeoutMs: INSTALL_MAX_TIMEOUT_MS,
      },
    );
  }
  return installWith;
}

async function readRelease(url: URL) {
  const signal = AbortSignal.timeout(15_000);
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal,
      });
      if (response.ok) return await response.json();
      await response.body?.cancel();
      if (
        attempt ||
        ![408, 500, 502, 503, 504].includes(response.status) ||
        response.headers.has('retry-after')
      )
        throw new Error('Could not read npm plugin release');
    } catch (error) {
      const code = ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code;
      if (
        attempt ||
        !code ||
        ![
          'EAI_AGAIN',
          'ECONNRESET',
          'ETIMEDOUT',
          'UND_ERR_SOCKET',
          'UND_ERR_CONNECT_TIMEOUT',
        ].includes(code)
      )
        throw error;
    }
    await delay(250, undefined, { signal });
  }
}

async function pluginRelease(name: string, version: string | undefined, registry: string) {
  if (pluginPackageSpec(name)?.name !== name) throw new Error('Invalid registry package name');
  const response = await readRelease(new URL(name + '/' + (version ?? 'latest'), registry));
  const metadata = z
    .object({
      name: z.literal(name),
      version: z.string(),
      hhPlugin: z.object({ runtimeApi: z.string().optional() }).optional(),
    })
    .parse(response);
  if (
    pluginPackageSpec(name + '@' + metadata.version)?.version !== metadata.version ||
    (version && version !== metadata.version)
  )
    throw new Error('Invalid npm plugin version');
  return { version: metadata.version, runtimeApi: metadata.hhPlugin?.runtimeApi };
}

export function latestPluginRelease(name: string, registry = 'https://registry.npmjs.org/') {
  return pluginRelease(name, undefined, registry);
}

export async function installPluginPackage(
  spec: string,
  target: string,
  registry = 'https://registry.npmjs.org/',
) {
  const parsed = pluginPackageSpec(spec);
  if (!parsed) throw new Error('Invalid registry package name');
  const release = await pluginRelease(parsed.name, parsed.version, registry);
  checkPluginRuntimeApi(release.runtimeApi);
  await installPrivateDirectory(target, async (stage, scratch) => {
    const local = join(
      dirname(process.execPath),
      windows ? '' : '../lib',
      'node_modules/npm/bin/npm-cli.js',
    );
    const install = await npmInstaller(
      scratch,
      (await isLocalRegularFile(local)) ? local : undefined,
    );
    await install(process.execPath, stage, [
      '--registry',
      registry,
      '--ignore-scripts',
      '--no-bin-links',
      '--omit=dev',
      '--save-exact',
      '--',
      parsed.name + '@' + release.version,
    ]);
  });
}

async function installPackage(
  kind: ManagedInstallKind,
  stage: string,
  scratch: string,
  context: InstallRunContext = {},
) {
  if (kind === 'antigravity') {
    const release = await antigravityRelease(platform);
    // Windows ships a single executable; Unix tarballs extract the `antigravity` binary.
    const payload = windows ? managedEntry(kind, stage).command : join(scratch, 'agy.tar.gz');
    if (windows) await prepareFilePath(payload);
    await fetchArchive(release.url, payload, scratch, release.sha512, 'sha512', 'hex', context);
    if (!windows) {
      context.onStage?.('installing');
      await runInstallProcess(systemTool('tar'), ['-xf', payload, '-C', stage, 'antigravity'], {
        env: installEnvironment(scratch),
        ...(context.signal ? { signal: context.signal } : {}),
        ...(context.stallTimeoutMs === undefined ? {} : { stallTimeoutMs: context.stallTimeoutMs }),
        maxTimeoutMs: 120_000,
      });
    }
    return;
  }
  if (kind === 'pi') {
    const hash = piHashes[platform];
    if (!hash) throw new Error('harness_install_unsupported');
    const archive = join(scratch, windows ? 'pi.zip' : 'pi.tar.gz');
    await fetchArchive(
      'https://github.com/earendil-works/pi/releases/download/v' +
        versions.pi +
        '/pi-' +
        platform +
        (windows ? '.zip' : '.tar.gz'),
      archive,
      scratch,
      hash,
      'sha256',
      'hex',
      context,
    );
    context.onStage?.('installing');
    // The Windows ZIP has pi.exe at its root; the Unix archives include the pi directory.
    const executable = managedEntry('pi', stage).command;
    if (windows) await prepareFilePath(executable);
    const destination = windows ? dirname(executable) : stage;
    await runInstallProcess(systemTool('tar'), ['-xf', archive, '-C', destination], {
      env: installEnvironment(scratch),
      ...(context.signal ? { signal: context.signal } : {}),
      ...(context.stallTimeoutMs === undefined ? {} : { stallTimeoutMs: context.stallTimeoutMs }),
      maxTimeoutMs: 120_000,
    });
    return;
  }
  const installWith = await npmInstaller(scratch, undefined, context);
  if (kind === 'opencode' || kind === 'claude-code') {
    const name = kind === 'opencode' ? openCodePackage : claudeCodePackage;
    await installWith(process.execPath, stage, [name + '@' + versions[kind]]);
  } else {
    // npm can replace binaries in its target tree during lifecycle scripts. Keep Node outside it.
    // The generic node package shells out to a global npm. Install its native payload directly.
    const nodePackage =
      platform === 'darwin-arm64'
        ? 'node-bin-darwin-arm64'
        : 'node-' + (windows ? 'win' : process.platform) + '-' + process.arch;
    await installWith(process.execPath, join(stage, 'runtime'), [
      'node@npm:' + nodePackage + '@24.22.1',
    ]);
    const packageName =
      kind === 'dsh' ? '@deepseek-ai/dsh' : kind === 'gemini' ? '@google/gemini-cli' : 'openclaw';
    await installWith(managedEntry(kind, stage).command, stage, [
      packageName + '@' + versions[kind],
    ]);
  }
}

// CLIs print a bare or prefixed version, such as `1.19.5`, `codex-cli 0.172.0` or `opencode v2.4.6`.
function parseCliVersion(output: string) {
  return /\bv?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)\b/.exec(output)?.[1];
}

// The version chooses the protocol to probe. Only a successful probe makes a CLI usable.
export function openCodeTransport(version: string) {
  return /^[01]\./.test(version) ? 'http' : 'acp';
}

// This lightweight probe only reads a CLI version.
async function cliVersion(entry: Entry, cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const { stdout } = await exec(entry.command, [...entry.args, '--version'], {
    timeout: 5000,
    windowsHide: true,
    maxBuffer: 65536,
    cwd,
    env,
    ...(signal ? { signal } : {}),
  });
  return parseCliVersion(stdout);
}

export async function probeHarnessVersion(entry: Entry) {
  try {
    return await withPrivateTempDirectory((cwd) => cliVersion(entry, cwd, installEnvironment(cwd)));
  } catch (error) {
    if (isPrivateTempDirectoryError(error)) throw error;
    return undefined;
  }
}

export async function probeHarness(kind: InstallKind, entry: Entry, signal?: AbortSignal) {
  const result = await inspectHarness(kind, entry, signal);
  return typeof result === 'string' ? result : undefined;
}

async function inspectHarness(kind: InstallKind, entry: Entry, signal?: AbortSignal) {
  try {
    if (signal?.aborted) return;
    if (kind === 'claude-code') {
      return await withPrivateTempDirectory(async (cwd) => {
        const env = installEnvironment(cwd);
        const harness = createHarness('claude-code', {
          cwd,
          command: entry.command,
          commandArgs: entry.args,
          env,
        });
        const stop = () => {
          void harness.dispose().catch(() => {});
        };
        signal?.addEventListener('abort', stop, { once: true });
        try {
          const info = await harness.describe();
          if (signal?.aborted) return;
          return info.availability === 'ready' ? (info.version ?? undefined) : undefined;
        } finally {
          signal?.removeEventListener('abort', stop);
          await harness.dispose();
        }
      });
    }
    if (kind === 'pi' || kind === 'dsh' || kind === 'antigravity' || kind === 'gemini') {
      return await withPrivateTempDirectory(async (cwd) => {
        const env = installEnvironment(cwd);
        if (kind === 'dsh') {
          env.DSH_HOME = join(cwd, '.dsh');
          env.DSH_TELEMETRY_DISABLED = '1';
        }
        const harness = createHarness(kind, {
          cwd,
          command: entry.command,
          commandArgs: entry.args,
          env,
        });
        const stop = () => {
          void harness.dispose().catch(() => {});
        };
        signal?.addEventListener('abort', stop, { once: true });
        try {
          const info = await harness.describe();
          if (signal?.aborted || info.availability !== 'ready') return;
          // The dsh ACP agent reports its plugin version independently of the installed CLI.
          return kind === 'dsh' ? await cliVersion(entry, cwd, env, signal) : info.version;
        } finally {
          signal?.removeEventListener('abort', stop);
          await harness.dispose();
        }
      });
    }
    if (kind === 'codex') return await usableCodexVersion(entry.command);
    return await withPrivateTempDirectory(async (home) => {
      if (signal?.aborted) return;
      const options = {
        env: installEnvironment(home),
        cwd: home,
        timeout: 15000,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      };
      const result = await exec(entry.command, [...entry.args, '--version'], {
        ...options,
        maxBuffer: 65536,
      });
      if (signal?.aborted) return;
      const version = parseCliVersion(result.stdout);
      if (!version) return;
      // Probing serve --help on an ACP CLI can hang. Verify the live ACP peer instead.
      if (kind === 'opencode' && openCodeTransport(version) === 'acp') {
        const harness = createHarness('opencode', {
          transport: 'acp',
          directory: home,
          command: entry.command,
          commandArgs: entry.args,
          env: options.env,
        });
        const stop = () => {
          void harness.dispose().catch(() => {});
        };
        signal?.addEventListener('abort', stop, { once: true });
        try {
          const info = await harness.describe();
          if (signal?.aborted) return;
          if (info.availability === 'ready' && info.version === version && info.capabilities.tools)
            return version;
          return { version, managedVersion: versions.opencode };
        } finally {
          signal?.removeEventListener('abort', stop);
          await harness.dispose();
        }
      }
      {
        const command = kind === 'opencode' ? 'serve' : 'gateway';
        const help = await exec(entry.command, [...entry.args, command, '--help'], {
          ...options,
          maxBuffer: 512000,
        });
        if (!(help.stdout + help.stderr).includes(command)) return;
      }
      return version;
    });
  } catch (error) {
    if (isPrivateTempDirectoryError(error)) throw error;
    return;
  }
}

export function createHarnessInstallations(
  directory: string,
  resources: string,
  login: RuntimeLaunchInput['codexLogin'] = {},
  options: {
    now?: () => number;
    probeCacheTtlMs?: number;
    darwinLoginPathDirs?: () => Promise<string[]>;
    installStallTimeoutMs?: number;
    bootstrapNpm?: (scratch: string, options?: NpmBootstrapOptions) => Promise<string>;
    curlCommand?: string;
  } = {},
) {
  const now = options.now ?? Date.now;
  const selectionFile = join(directory, 'harnesses', 'codex-entry.json');
  async function selection() {
    let stored = await readLocalConfigText(selectionFile, { optional: true });
    if (stored === undefined) {
      await updatePrivateTextFile(selectionFile, async (current) => {
        if (current !== undefined) return current;
        const legacy = await readLocalConfigText(join(directory, 'desktop-settings.json'), {
          optional: true,
        });
        const old = z
          .object({ chosenCodexPath: z.string().optional(), codexPath: z.string().optional() })
          .parse(JSON.parse(legacy ?? '{}'));
        return JSON.stringify({ selected: old.chosenCodexPath, fallback: old.codexPath });
      });
      stored = await readLocalConfigText(selectionFile);
    }
    return parseSelection(stored);
  }
  function parseSelection(stored: string | undefined) {
    const value: unknown = JSON.parse(stored ?? '{}');
    return typeof value === 'string'
      ? { selected: value, fallback: undefined, lastVerified: undefined }
      : z
          .object({
            selected: z.string().optional(),
            fallback: z.string().optional(),
            lastVerified: z.string().optional(),
          })
          .parse(value);
  }
  async function saveSelection(path: string) {
    await selection();
    let changed = false;
    await updatePrivateTextFile(selectionFile, (current) => {
      const previous = parseSelection(current);
      changed = previous.selected !== path;
      return JSON.stringify({ ...previous, selected: path });
    });
    return changed;
  }
  const tools = join(directory, 'harnesses', 'tools');
  const root = (kind: ManagedInstallKind) => join(tools, kind + '-' + versions[kind] + '-managed');
  const darwinShellPathTtlMs = 30 * 60_000;
  let darwinShellPathCache: { dirs: string[]; expiresAt: number } | undefined;
  let darwinShellPathPending: Promise<string[]> | undefined;
  function refreshDarwinLoginPath(home: string): Promise<string[]> {
    if (!darwinShellPathPending) {
      const shellEnv = { ...installEnvironment(home) };
      delete shellEnv.TMPDIR;
      delete shellEnv.TEMP;
      delete shellEnv.TMP;
      const readDirs = options.darwinLoginPathDirs
        ? options.darwinLoginPathDirs()
        : exec('/bin/zsh', ['-lic', 'printf "%s\\n" "$PATH"'], {
            cwd: home,
            env: shellEnv,
            timeout: 2500,
            maxBuffer: 16384,
          }).then((shell) => {
            const line = shell.stdout.trim().split('\n').at(-1) ?? '';
            return line.split(delimiter).filter(isAbsolute);
          });
      darwinShellPathPending = readDirs
        .then((dirs) => {
          const valid = dirs.filter(isAbsolute);
          darwinShellPathCache = { dirs: valid, expiresAt: now() + darwinShellPathTtlMs };
          return valid;
        })
        .catch(() => {
          darwinShellPathCache = {
            dirs: darwinShellPathCache?.dirs ?? [],
            expiresAt: now() + 60_000,
          };
          return darwinShellPathCache.dirs;
        })
        .finally(() => {
          darwinShellPathPending = undefined;
        });
    }
    return darwinShellPathPending;
  }
  async function darwinLoginPathDirs(home: string, signal?: AbortSignal): Promise<string[]> {
    if (darwinShellPathCache) {
      if (now() >= darwinShellPathCache.expiresAt) void refreshDarwinLoginPath(home);
      return darwinShellPathCache.dirs;
    }
    const pending = refreshDarwinLoginPath(home);
    if (!signal) return pending;
    if (signal.aborted) return [];
    return Promise.race([
      pending,
      new Promise<string[]>((resolve) => {
        signal.addEventListener('abort', () => resolve([]), { once: true });
      }),
    ]);
  }
  async function* candidates(kind: InstallKind, signal?: AbortSignal): AsyncGenerator<Entry> {
    if (kind === 'opencode' || kind === 'claude-code') {
      // Prefer the host's unqualified command, even when an earlier directory has only opencode2.
      const path = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
      for (const name of executableNames(kind))
        for (const dir of path) yield* executableEntries(dir, name);
    }
    if (kind === 'codex') {
      const saved = await selection();
      if (saved.selected && isAbsolute(saved.selected)) yield direct(saved.selected);
      for (const entry of await managedCodexEntries(directory, resources))
        yield direct(entry.command);
      if (saved.lastVerified && isAbsolute(saved.lastVerified)) yield direct(saved.lastVerified);
      if (saved.fallback && isAbsolute(saved.fallback)) yield direct(saved.fallback);
    } else {
      yield managedEntry(kind, root(kind));
      const otherVersions = (await listDirectories(tools))
        .filter((name) => {
          const match = /^([\w-]+?)-(\d+\.\d+\.\d+(?:-[\w.]+)?)-managed$/.exec(name);
          return match?.[1] === kind && match[2] !== versions[kind];
        })
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      for (const name of otherVersions) {
        const previous = join(tools, name);
        yield managedEntry(kind, previous);
        if (kind === 'opencode') yield openCodeEntry(previous, 'opencode-ai');
      }
      // Entries installed by releases preceding the Runtime-managed layout.
      if (kind === 'opencode') yield direct(join(tools, 'opencode-1.19.5/bin/opencode'));
      if (kind === 'openclaw' && platform === 'darwin-arm64')
        yield {
          command: join(tools, 'openclaw-2026.10.9/node-v24.22.1-darwin-arm64/bin/node'),
          args: [join(tools, 'openclaw-2026.10.9/node_modules/openclaw/openclaw.mjs')],
        };
    }
    const home = homedir();
    const binaryNames = executableNames(kind);
    const dirs = [
      ...(kind === 'opencode' ? [] : (process.env.PATH ?? '').split(delimiter)),
      ...(kind === 'opencode' ? [join(home, '.opencode/bin')] : []),
      join(home, '.local/bin'),
      join(home, 'Library/pnpm'),
      join(home, '.bun/bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    const directories = new Set(dirs.filter(isAbsolute));
    for (const dir of directories) {
      for (const binaryName of binaryNames) yield* executableEntries(dir, binaryName);
      if (windows && kind === 'openclaw')
        yield {
          command: process.execPath,
          args: [join(dir, 'node_modules/openclaw/openclaw.mjs')],
        };
      if (windows && kind === 'dsh') {
        // A global npm install publishes a .cmd shim. Invoke its script with a host Node.
        const script = join(dir, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
        if (await isLocalRegularFile(script))
          for (const nodeDir of directories)
            yield { command: join(nodeDir, 'node.exe'), args: [script] };
      }
      if (windows && kind === 'claude-code') {
        const script = join(dir, 'node_modules/@anthropic-ai/claude-code/cli.js');
        if (await isLocalRegularFile(script))
          for (const nodeDir of directories)
            yield { command: join(nodeDir, 'node.exe'), args: [script] };
      }
      if (windows && kind === 'gemini') {
        const script = join(dir, 'node_modules/@google/gemini-cli/bundle/gemini.js');
        if (await isLocalRegularFile(script))
          for (const nodeDir of directories)
            yield { command: join(nodeDir, 'node.exe'), args: [script] };
      }
      if (windows && kind === 'pi')
        yield {
          command: process.execPath,
          args: [join(dir, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')],
        };
    }
    if (kind === 'codex' && windows) {
      const command = await findWindowsCodex('');
      if (command) yield direct(command);
    }
    if (process.platform === 'darwin') {
      const shellDirs = await darwinLoginPathDirs(home, signal);
      for (const binaryName of binaryNames) {
        for (const dir of shellDirs) {
          if (signal?.aborted) return;
          if (directories.has(dir)) continue;
          yield* executableEntries(dir, binaryName);
        }
      }
      for (const apps of ['/Applications', join(home, 'Applications')]) {
        if (kind === 'dsh')
          yield direct(join(apps, 'DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'));
        if (kind === 'codex')
          for (const app of ['Codex.app', 'ChatGPT.app'])
            yield direct(
              join(apps, app, 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
            );
      }
    }
  }
  // Discovery and the Codex detail request can overlap. Share each live CLI probe and cache
  // positive probes keyed by executable/script file revision so repeat status checks stay fast.
  const probes = new Map<string, ReturnType<typeof inspectHarness>>();
  const verifiedProbeTtlMs = options.probeCacheTtlMs ?? 30 * 60_000;
  let probeGeneration = 0;
  const verifiedProbes = new Map<
    string,
    {
      revision: string | null;
      value: Awaited<ReturnType<typeof inspectHarness>>;
      expiresAt: number;
    }
  >();
  const refreshingProbes = new Map<string, Promise<unknown>>();
  function clearProbeCache() {
    probeGeneration += 1;
    verifiedProbes.clear();
    refreshingProbes.clear();
  }
  function runFreshProbe(
    kind: InstallKind,
    entry: Entry,
    versionOnly: boolean,
    cacheKey: string,
    revision: string | null,
    signal?: AbortSignal,
  ) {
    const generation = probeGeneration;
    const task =
      versionOnly &&
      kind !== 'opencode' &&
      kind !== 'antigravity' &&
      kind !== 'gemini' &&
      kind !== 'dsh' &&
      kind !== 'claude-code'
        ? kind === 'codex'
          ? versionForStatus(entry.command)
          : probeHarnessVersion(entry)
        : probe(kind, entry, signal);
    return task.then(
      (result) => {
        if (generation !== probeGeneration) return result;
        if (result) {
          verifiedProbes.set(cacheKey, {
            revision,
            value: result,
            expiresAt: now() + verifiedProbeTtlMs,
          });
        } else if (!signal?.aborted && verifiedProbes.get(cacheKey)?.revision === revision) {
          verifiedProbes.delete(cacheKey);
        }
        return result;
      },
      (error) => {
        if (
          generation === probeGeneration &&
          !signal?.aborted &&
          verifiedProbes.get(cacheKey)?.revision === revision
        ) {
          verifiedProbes.delete(cacheKey);
        }
        throw error;
      },
    );
  }
  async function cachedProbe(
    kind: InstallKind,
    entry: Entry,
    versionOnly: boolean,
    signal?: AbortSignal,
  ) {
    const cacheKey = JSON.stringify([kind, versionOnly, entry.command, entry.args]);
    const revision = await acpEntryIdentity({ ...entry, version: '' });
    const cached = verifiedProbes.get(cacheKey);
    if (cached && cached.revision === revision) {
      if (now() >= cached.expiresAt && !refreshingProbes.has(cacheKey)) {
        const refresh = runFreshProbe(kind, entry, versionOnly, cacheKey, revision)
          .catch(() => undefined)
          .finally(() => {
            if (refreshingProbes.get(cacheKey) === refresh) refreshingProbes.delete(cacheKey);
          });
        refreshingProbes.set(cacheKey, refresh);
      }
      return cached.value;
    }
    return runFreshProbe(kind, entry, versionOnly, cacheKey, revision, signal);
  }
  function probe(kind: InstallKind, entry: Entry, signal?: AbortSignal) {
    if (signal) return inspectHarness(kind, entry, signal);
    const key = JSON.stringify([kind, entry.command, entry.args]);
    const existing = probes.get(key);
    if (existing) return existing;
    const result = inspectHarness(kind, entry).finally(() => probes.delete(key));
    probes.set(key, result);
    return result;
  }
  type Found = Entry & {
    version: string;
    unsupportedOpenCode?: HarnessInstallationStatus['unsupportedOpenCode'];
  };
  let findingCodex: Promise<Found | undefined> | undefined;
  let inspectingCodex: Promise<Found | undefined> | undefined;
  function discover(
    kind: InstallKind,
    versionOnly = false,
    signal?: AbortSignal,
    transport?: 'http' | 'acp',
  ) {
    if (kind !== 'codex') return find(kind, versionOnly, signal, transport);
    if (signal) return find(kind, versionOnly, signal);
    if (versionOnly)
      return (inspectingCodex ??= find(kind, true).finally(() => {
        inspectingCodex = undefined;
      }));
    return (findingCodex ??= find(kind).finally(() => {
      findingCodex = undefined;
    }));
  }
  async function find(
    kind: InstallKind,
    versionOnly = false,
    signal?: AbortSignal,
    transport?: 'http' | 'acp',
  ): Promise<Found | undefined> {
    if (!selectedHarnesses().includes(kind) || signal?.aborted) return;
    const seen = new Set<string>();
    let unsupported: Found | undefined;
    for await (const entry of candidates(kind, signal)) {
      if (signal?.aborted) return;
      const key = JSON.stringify(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      if (kind === 'opencode') {
        const path = await resolveLocalExecutableFile(entry.command);
        if (!path || seen.has(path)) continue;
        seen.add(path);
      } else if (
        !(await isLocalExecutableFile(entry.command)) ||
        (entry.args[0] && !(await isLocalRegularFile(entry.args[0])))
      )
        continue;
      if (signal?.aborted) return;
      const result = await cachedProbe(kind, entry, versionOnly, signal);
      if (signal?.aborted) return;
      if (result) {
        if (typeof result !== 'string') {
          if (!transport)
            unsupported ??= { ...entry, version: result.version, unsupportedOpenCode: result };
          continue;
        }
        const version = result;
        if (transport && openCodeTransport(version) !== transport) continue;
        if (kind === 'codex' && (await selection()).lastVerified !== entry.command) {
          await updatePrivateTextFile(selectionFile, (current) =>
            JSON.stringify({ ...parseSelection(current), lastVerified: entry.command }),
          );
        }
        return { ...entry, version };
      }
    }
    return signal?.aborted ? undefined : unsupported;
  }
  type DiscoveredHarness = NonNullable<Awaited<ReturnType<typeof discover>>>;
  interface ActiveInstall {
    controller: AbortController;
    promise: Promise<DiscoveredHarness>;
    settled: Promise<void>;
    progress: HarnessInstallProgress;
    cancelRequested: boolean;
  }
  const activeInstalls = new Map<InstallKind, ActiveInstall>();
  const lastInstallProgress = new Map<InstallKind, HarnessInstallProgress>();
  const stallTimeoutMs = options.installStallTimeoutMs ?? DEFAULT_INSTALL_STALL_TIMEOUT_MS;

  function installProgress(kind: InstallKind): HarnessInstallProgress {
    const active = activeInstalls.get(kind);
    if (active) return { ...active.progress };
    const terminal = lastInstallProgress.get(kind);
    return terminal ? { ...terminal } : { kind, state: 'idle' };
  }

  function updateStage(job: ActiveInstall, stage: HarnessInstallStage) {
    if (job.progress.stage === stage) return;
    job.progress = {
      kind: job.progress.kind,
      state: 'running',
      stage,
      ...(job.cancelRequested ? { cancelling: true } : {}),
    };
  }

  function updateDownloadBytes(job: ActiveInstall, receivedBytes: number, totalBytes?: number) {
    const percent =
      totalBytes && totalBytes > 0
        ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100))
        : undefined;
    job.progress = {
      kind: job.progress.kind,
      state: 'running',
      stage: 'downloading',
      receivedBytes,
      ...(totalBytes && totalBytes > 0 ? { totalBytes } : {}),
      ...(percent !== undefined ? { percent } : {}),
      ...(job.cancelRequested ? { cancelling: true } : {}),
    };
  }

  async function runInstall(kind: InstallKind, job: ActiveInstall) {
    const { signal } = job.controller;
    const checkAborted = () => {
      if (signal.aborted) throw new Error('harness_install_cancelled');
    };
    darwinShellPathCache = undefined;
    clearProbeCache();
    if (!selectedHarnesses().includes(kind)) throw new Error('harness_unavailable');
    if (!isInstallableHarnessKind(kind)) throw new Error('harness_install_unsupported');
    checkAborted();
    const current = await discover(kind, false, signal);
    checkAborted();
    if (current && !current.unsupportedOpenCode) return current;
    if (kind === 'codex') {
      const onCodexProgress = (
        progress:
          | { phase: 'checking' | 'verifying' | 'installing' }
          | { phase: 'downloading'; receivedBytes: number; totalBytes: number },
      ) => {
        if (progress.phase === 'downloading') {
          updateDownloadBytes(job, progress.receivedBytes, progress.totalBytes);
        } else {
          updateStage(job, progress.phase === 'checking' ? 'downloading' : 'installing');
        }
      };
      const command = await distributionCodex(
        directory,
        resources,
        onCodexProgress,
        signal,
        options.curlCommand,
      );
      checkAborted();
      if (!command) {
        if (!supported) throw new Error('harness_install_unsupported');
        await selectCodexRelease(
          directory,
          null,
          onCodexProgress,
          undefined,
          signal,
          options.curlCommand,
        );
      }
    } else {
      await installPrivateDirectory(root(kind), async (stage, scratch) => {
        await installPackage(kind, stage, scratch, {
          signal,
          stallTimeoutMs,
          onStage: (next) => updateStage(job, next),
          onProgress: (receivedBytes, totalBytes) =>
            updateDownloadBytes(job, receivedBytes, totalBytes),
          ...(options.bootstrapNpm ? { bootstrap: options.bootstrapNpm } : {}),
        });
        checkAborted();
        updateStage(job, 'initializing');
        const probeSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(Math.max(stallTimeoutMs, 15_000)),
        ]);
        const version = await probeHarness(kind, managedEntry(kind, stage), probeSignal);
        if (signal.aborted) throw new Error('harness_install_cancelled');
        if (probeSignal.aborted) throw new Error('harness_install_timed_out');
        if (!version || (kind === 'opencode' && !/^2\.\d+\.\d+$/.test(version)))
          throw new Error('harness_install_probe_failed');
      });
    }
    checkAborted();
    updateStage(job, 'initializing');
    const result = await discover(kind, false, signal);
    checkAborted();
    if (!result || result.unsupportedOpenCode) throw new Error('harness_install_probe_failed');
    return result;
  }

  async function startInstall(kind: InstallKind): Promise<DiscoveredHarness> {
    while (true) {
      const existing = activeInstalls.get(kind);
      if (!existing) break;
      if (!existing.cancelRequested) return existing.promise;
      await existing.settled;
    }
    const controller = new AbortController();
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const job: ActiveInstall = {
      controller,
      promise: undefined as unknown as Promise<DiscoveredHarness>,
      settled,
      progress: { kind, state: 'running', stage: 'downloading' },
      cancelRequested: false,
    };
    job.promise = runInstall(kind, job)
      .then(
        (result) => {
          lastInstallProgress.set(kind, { kind, state: 'succeeded' });
          return result;
        },
        (error) => {
          const message = error instanceof Error ? error.message : String(error);
          const state =
            message === 'harness_install_cancelled'
              ? 'cancelled'
              : message === 'harness_install_timed_out'
                ? 'timed_out'
                : 'failed';
          lastInstallProgress.set(kind, {
            kind,
            state,
            ...(job.progress.stage ? { stage: job.progress.stage } : {}),
          });
          throw error;
        },
      )
      .finally(() => {
        if (activeInstalls.get(kind) === job) activeInstalls.delete(kind);
        resolveSettled();
      });
    activeInstalls.set(kind, job);
    return job.promise;
  }

  async function cancelInstall(kind: InstallKind): Promise<HarnessInstallProgress> {
    const job = activeInstalls.get(kind);
    if (!job) return installProgress(kind);
    job.cancelRequested = true;
    job.progress = { ...job.progress, cancelling: true };
    job.controller.abort();
    await job.settled;
    return installProgress(kind);
  }
  async function codexCandidates() {
    const seen = new Set<string>();
    const entries: Entry[] = [];
    for await (const entry of candidates('codex')) {
      if (
        !seen.has(entry.command) &&
        !entry.args.length &&
        (await isLocalExecutableFile(entry.command))
      ) {
        seen.add(entry.command);
        entries.push(entry);
      }
    }
    const results = await Promise.allSettled(
      entries.map(async (entry) => {
        const version = await probe('codex', entry);
        return typeof version === 'string' ? { command: entry.command, version } : undefined;
      }),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    return results.flatMap((result) =>
      result.status === 'fulfilled' && result.value ? [result.value] : [],
    );
  }
  return {
    async codexStatus(selectedOnly = false): Promise<CodexInstallationStatus> {
      const abort = new AbortController();
      const allTask = selectedOnly
        ? discover('codex', true).then((entry) => (entry ? [entry] : []))
        : codexCandidates();
      const releaseTask = selectedOnly
        ? Promise.resolve(undefined)
        : releaseForStatus(directory, abort.signal);
      const policyTask = distributionPolicy(resources);
      void allTask.catch(() => abort.abort());
      void releaseTask.catch(() => abort.abort());
      void policyTask.catch(() => abort.abort());
      const [allResult, releaseResult, policyResult] = await Promise.allSettled([
        allTask,
        releaseTask,
        policyTask,
      ]);
      if (allResult.status === 'rejected') throw allResult.reason;
      if (releaseResult.status === 'rejected') throw releaseResult.reason;
      if (policyResult.status === 'rejected') throw policyResult.reason;
      const all = allResult.value;
      const release = releaseResult.value;
      const policy = policyResult.value;
      const selected = selectedHarnesses().includes('codex') ? all[0] : undefined;
      const local = login.isolatedCodexHome ? await readLocalCodexLogin() : undefined;
      const loginStatus =
        login.reuseLocalCodexLogin && login.isolatedCodexHome
          ? local &&
            (!login.localCodexAccountKey || login.localCodexAccountKey === local.accountKey)
            ? 'localChatgpt'
            : 'signedOut'
          : selected
            ? await codexLoginStatus(
                selected.command,
                login.isolatedCodexHome ? join(directory, 'codex-home') : undefined,
              )
            : 'unknown';
      return {
        requiresLocalLogin: !policy,
        installOnFirstLogin: policy?.mode === 'download',
        canApplyCodex: true,
        runningPath: selected?.command ?? '',
        candidates: all.map((entry) => entry.command),
        currentVersion: selected?.version ?? null,
        cliAvailability: selected ? 'available' : 'unavailable',
        loginStatus,
        accountManageable: login.isolatedCodexHome === true,
        preferLocalAccount: login.reuseLocalCodexLogin === undefined,
        ...(local ? { localAccountKey: local.accountKey } : {}),
        recommendedVersion: release?.recommendedVersion ?? null,
        latestVersionIsCached: release?.latestVersionIsCached ?? false,
        canRepair: supported && !selected,
        canUpdate:
          !!selected &&
          !!release?.release &&
          needsUpdate(selected.version, release.release.version),
        helperFailures: [],
        restartRequired: false,
      };
    },
    async selectCodex(path: string) {
      if (!(await codexCandidates()).some((entry) => entry.command === path))
        throw new Error('harness_unknown_entry');
      clearProbeCache();
      return saveSelection(path);
    },
    async updateCodex(version: string) {
      validateCodexUpdate(version);
      const path = await selectCodexRelease(directory, version);
      clearProbeCache();
      return saveSelection(path);
    },
    discover,
    geminiDataRoot: directory,
    installProgress,
    cancelInstall,
    install: startInstall,
  };
}
