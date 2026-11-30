import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { readLocalCodexLogin } from '@hh/credentials';
import {
  copyInstallPayload,
  hashLocalFile,
  installPrivateDirectory,
  isLocalExecutableFile,
  isLocalRegularFile,
  listDirectories,
  resolveLocalExecutableFile,
  withPrivateTempDirectory,
  localFileSize,
  readLocalConfigText,
  readWorkspaceText,
  updatePrivateTextFile,
  writePrivateTextFile,
} from '@hh/fs';
import { z } from 'zod';
import { prepareDesktop, readDesktopSettings, saveDetectedCodex } from './settings.js';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const executableName = (name: string) => (windows ? name + '.exe' : name);
const binaryName = executableName('codex');
const packageTarget = windows ? 'x86_64-pc-windows-msvc' : 'aarch64-apple-darwin';
const artifact = 'codex-package-' + packageTarget + '.tar.gz';
const systemTool = (name: 'curl' | 'tar') =>
  windows ? join(process.env.SystemRoot!, 'System32', name + '.exe') : '/usr/bin/' + name;
const helpers = ['codex-code-mode-host', 'codex-exec-server'];
const supported =
  (process.platform === 'darwin' && process.arch === 'arm64') ||
  (windows && process.arch === 'x64');
const probeTimeout = 5_000;
const installProbeTimeout = 30_000;
const versionPattern = /^(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?$/;
const stableVersion = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;
const codexDirectory = (directory: string, version: string) =>
  join(directory, 'codex-cli', version);
const sources = ['openai', 'github'] as const;
type ReleaseSource = (typeof sources)[number];
const openaiReleases = 'https://releases.openai.com/codex';
const githubReleases = 'https://api.github.com/repos/openai/codex/releases';
const releaseUrl = (source: ReleaseSource, version: string) =>
  source === 'openai'
    ? `${openaiReleases}/releases/${version}/${artifact}`
    : `https://github.com/openai/codex/releases/download/rust-v${version}/${artifact}`;
const releaseSchema = z.object({
  tag_name: z.string(),
  draft: z.literal(false).optional(),
  prerelease: z.literal(false).optional(),
  assets: z.array(z.object({ name: z.string() }).passthrough()),
});
const releaseSize = z.number().int().positive().max(300_000_000);
const assetSchema = z.object({
  browser_download_url: z.string(),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  size: releaseSize.optional(),
});
const cachedReleaseSchema = z
  .object({
    source: z.enum(sources).default('github'),
    version: z.string().regex(stableVersion),
    size: releaseSize.optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .refine(({ source, size }) => source === 'openai' || size !== undefined);
type Release = z.infer<typeof cachedReleaseSchema>;
class CodexReleaseInstallError extends Error {}

type CodexUpdateProgress =
  | { phase: 'checking' | 'verifying' | 'installing' }
  | { phase: 'downloading'; receivedBytes: number; totalBytes: number };

export type CodexCliAvailability = 'available' | 'unavailable' | 'unknown';
const loginMethods = [
  ['Logged in using ChatGPT', 'chatgpt'],
  ['Logged in using access token', 'accessToken'],
  ['Logged in using personal access token', 'personalAccessToken'],
  ['Logged in using workload identity', 'workloadIdentity'],
  ['Logged in using Amazon Bedrock API key', 'bedrockApiKey'],
  ['Logged in using Amazon Bedrock AWS access keys', 'bedrockAwsKeys'],
] as const;
export type CodexLoginStatus =
  | (typeof loginMethods)[number][1]
  | 'localChatgpt'
  | 'apiKey'
  | 'signedOut'
  | 'unknown';

export async function codexLoginStatus(
  path: string,
  home?: string,
  commandArgs: string[] = [],
): Promise<CodexLoginStatus> {
  if (!isAbsolute(path)) return 'unknown';
  return new Promise((resolve) => {
    execFile(
      path,
      [...commandArgs, 'login', 'status'],
      {
        windowsHide: true,
        env: { ...process.env, ...(home ? { CODEX_HOME: home } : {}) },
        timeout: probeTimeout,
        maxBuffer: 32_768,
      },
      (error, stdout, stderr) => {
        // 只返回识别到的状态，原始输出可能包含部分密钥。
        const lines = (stdout + '\n' + stderr).split(/\r?\n/).map((line) => line.trim());
        if (error) {
          resolve(error.code === 1 && lines.includes('Not logged in') ? 'signedOut' : 'unknown');
          return;
        }
        for (const [message, method] of loginMethods) {
          if (lines.includes(message)) return resolve(method);
        }
        const apiKey = lines.some((line) =>
          /^(?:API key configured|Logged in using an API key)(?: - |$)/i.test(line),
        );
        resolve(apiKey ? 'apiKey' : 'unknown');
      },
    );
  });
}

async function profileLoginStatus(
  path: string,
  home: string | undefined,
  reuseLocalLogin: boolean,
  commandArgs?: string[],
): Promise<CodexLoginStatus> {
  if (home && reuseLocalLogin && (await readLocalCodexLogin())) return 'localChatgpt';
  return codexLoginStatus(path, home, commandArgs);
}

async function fetchRelease(
  directory: string,
  source: ReleaseSource,
  githubVersion?: string,
): Promise<Release | null> {
  let metadata: Release;
  try {
    const url =
      source === 'openai'
        ? openaiReleases + '/channels/latest'
        : githubReleases + (githubVersion ? '/tags/rust-v' + githubVersion : '/latest');
    const response = await fetch(url, {
      headers: { accept: source === 'openai' ? 'application/json' : 'application/vnd.github+json' },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(7_000),
    });
    if (!response.ok) return null;
    const release = releaseSchema.parse(await response.json());
    const version = release.tag_name.startsWith('rust-v') ? release.tag_name.slice(6) : '';
    if (source === 'github' && (release.draft !== false || release.prerelease !== false))
      return null;
    const asset = assetSchema.parse(release.assets.find((entry) => entry.name === artifact));
    if (
      !stableVersion.test(version) ||
      (githubVersion && version !== githubVersion) ||
      asset.browser_download_url !== releaseUrl(source, version)
    )
      return null;
    metadata = cachedReleaseSchema.parse({
      source,
      version,
      size: asset.size,
      sha256: asset.digest.slice('sha256:'.length),
    });
  } catch {
    return null;
  }
  // Failure to refresh the optional cache does not invalidate a verified response.
  await writePrivateTextFile(
    join(directory, 'codex-cli-release.json'),
    JSON.stringify(metadata) + '\n',
  ).catch(() => undefined);
  return metadata;
}

async function cachedRelease(directory: string) {
  try {
    const contents = await readLocalConfigText(join(directory, 'codex-cli-release.json'), {
      optional: true,
      maxBytes: 1024,
    });
    if (contents === undefined) return null;
    return cachedReleaseSchema.parse(JSON.parse(contents));
  } catch {
    return null;
  }
}

async function releaseForStatus(directory: string) {
  const latest =
    (await fetchRelease(directory, 'openai')) ?? (await fetchRelease(directory, 'github'));
  if (latest)
    return { release: latest, recommendedVersion: latest.version, latestVersionIsCached: false };
  const release = await cachedRelease(directory);
  if (release)
    return { release: null, recommendedVersion: release.version, latestVersionIsCached: true };
  // Older versions cached only the displayed version, so it cannot authorize a download.
  const cache = join(directory, 'codex-cli-recommended-version');
  const cached = await readLocalConfigText(cache, { optional: true, maxBytes: 64 })
    .then((text) => text?.trim())
    .catch(() => undefined);
  const recommendedVersion = cached && stableVersion.test(cached) ? cached : null;
  return { release: null, recommendedVersion, latestVersionIsCached: recommendedVersion !== null };
}

export async function codexHelperFailures(command: string, timeout = probeTimeout) {
  if (!command || !isAbsolute(command)) return helpers;
  let executable = await resolveLocalExecutableFile(command);
  if (!executable) return helpers;
  // The npm shim and the macOS application launcher delegate to the packaged binary.
  if (basename(executable) === 'codex.js' && basename(dirname(executable)) === 'bin') {
    const packageName = '@openai/codex-darwin-' + (process.arch === 'arm64' ? 'arm64' : 'x64');
    let vendor = join(dirname(dirname(executable)), 'vendor');
    try {
      const manifest = createRequire(executable).resolve(packageName + '/package.json');
      vendor = join(dirname(manifest), 'vendor');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
    }
    executable = join(
      vendor,
      process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin',
      'bin',
      'codex',
    );
    if (!(await isLocalExecutableFile(executable))) return helpers;
  }
  const sibling = dirname(executable);
  const bundle = 'CodexCLI.app/Contents/MacOS/codex';
  const outer = executable.endsWith('/' + bundle)
    ? dirname(dirname(dirname(sibling)))
    : dirname(sibling);
  const packageBin = join(outer, 'bin');
  const packaged = await isLocalRegularFile(join(outer, 'codex-package.json'));
  // Even a help command can initialize Codex's PATH aliases. Keep the probe isolated.
  return withPrivateTempDirectory(async (home) => {
    const results = await Promise.all(
      helpers.map(async (name) => {
        const resource = join(outer, 'codex-resources', name);
        const binary =
          packaged && name === 'codex-code-mode-host' && (await isLocalRegularFile(resource))
            ? resource
            : join(packaged ? packageBin : sibling, executableName(name));
        if (!(await isLocalExecutableFile(binary))) return name;
        try {
          await exec(binary, ['--help'], {
            windowsHide: true,
            env: { ...process.env, CODEX_HOME: home },
            timeout,
            maxBuffer: 65_536,
          });
          return null;
        } catch {
          return name;
        }
      }),
    );
    return results.filter((name) => name !== null);
  });
}

async function codexVersion(path: string, timeout = probeTimeout) {
  if (!path) return null;
  if (!isAbsolute(path)) throw new Error('desktop_codex_version_invalid');
  const result = await withPrivateTempDirectory((home) =>
    exec(path, ['--version'], {
      windowsHide: true,
      env: { ...process.env, CODEX_HOME: home },
      timeout,
      maxBuffer: 32_768,
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw new Error('desktop_codex_version_unavailable', { cause: error });
    }),
  );
  if (!result) return null;
  const line = result.stdout.split(/\r?\n/).find((value) => value.startsWith('codex-cli '));
  const version = line?.slice('codex-cli '.length).trim();
  if (!version || !versionPattern.test(version)) throw new Error('desktop_codex_version_invalid');
  return version;
}

async function canStartAppServer(
  command: string,
  timeout = probeTimeout,
  commandArgs: string[] = [],
) {
  return withPrivateTempDirectory((home) =>
    exec(command, [...commandArgs, 'app-server', '--help'], {
      windowsHide: true,
      env: { ...process.env, CODEX_HOME: home },
      timeout,
      maxBuffer: 65_536,
    }).then(
      () => true,
      () => false,
    ),
  );
}

function needsUpdate(version: string | null | undefined, recommendedVersion: string) {
  if (version == null) return true;
  const current = versionPattern.exec(version)!;
  const recommended = recommendedVersion.split('.').map(Number);
  for (const [index, part] of recommended.entries()) {
    const installed = Number(current[index + 1]);
    if (installed !== part) return installed < part;
  }
  return Boolean(current[4]);
}

async function versionForStatus(path: string, timeout = probeTimeout) {
  try {
    return await codexVersion(path, timeout);
  } catch (error) {
    if (
      error instanceof Error &&
      ['desktop_codex_version_invalid', 'desktop_codex_version_unavailable'].includes(error.message)
    )
      return undefined;
    throw error;
  }
}

/** Discover a CLI independently of the helper checks reported in Settings. */
export async function findWindowsCodex(configured: string, searchPath?: string) {
  const candidates = (searchPath ?? process.env.PATH ?? '')
    .split(';')
    .map((part) => part.trim().replace(/^"(.*)"$/, '$1'))
    .filter((dir) => /^[a-z]:[\\/]/i.test(dir))
    .map((dir) => join(dir, 'codex.exe'));
  for (const path of new Set([configured, ...candidates])) {
    if (!isAbsolute(path) || !path.toLowerCase().endsWith('.exe')) continue;
    if ((await isLocalExecutableFile(path)) && typeof (await versionForStatus(path)) === 'string')
      return path;
  }
  // Explicit search paths also serve callers that validate a single selected executable.
  if (!windows || searchPath !== undefined) return '';
  let locations: string;
  try {
    const { stdout } = await exec(
      join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop).InstallLocation',
      ],
      { timeout: probeTimeout, windowsHide: true },
    );
    locations = stdout;
  } catch {
    // AppX package discovery is optional on Windows systems without a working AppX provider.
    return '';
  }
  for (const directory of locations.split(/\r?\n/).map((line) => line.trim())) {
    if (!isAbsolute(directory)) continue;
    const path = join(directory, 'app', 'resources', 'codex.exe');
    if ((await isLocalExecutableFile(path)) && typeof (await versionForStatus(path)) === 'string')
      return path;
  }
  return '';
}

export async function isUsableCodex(
  path: string,
  expectedVersion?: string,
  timeout = probeTimeout,
) {
  const version = await versionForStatus(path, timeout);
  return (
    typeof version === 'string' &&
    (expectedVersion === undefined || version === expectedVersion) &&
    (await codexHelperFailures(path, timeout)).length === 0 &&
    (await canStartAppServer(path, timeout))
  );
}

async function localCodexForRepair(
  directory: string,
  codexPath: string,
  candidates: string[],
  timeout = probeTimeout,
) {
  const versions = (await listDirectories(join(directory, 'codex-cli')))
    .filter((version) => stableVersion.test(version))
    .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }));
  const managed = versions.map((version) =>
    join(codexDirectory(directory, version), 'bin', binaryName),
  );
  for (const path of new Set([codexPath, ...managed, ...candidates])) {
    if (isAbsolute(path) && (await isUsableCodex(path, undefined, timeout))) return path;
  }
}

const distributionURL = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
  });

const distributionSchema = z.strictObject({
  distribution: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  mode: z.enum(['bundled', 'download']),
  version: z.string().regex(stableVersion).optional(),
  target: z.literal(packageTarget),
  downloadURL: distributionURL.optional(),
  fallbackURLs: z.array(distributionURL).optional(),
  shaURL: distributionURL.optional(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

const helperCodexRoot = (directory: string) => join(directory, 'HH Helper', 'codex-cli');
function insideCodexRoot(root: string, command: string): boolean {
  if (!command) return false;
  const child = relative(root, command);
  return child !== '' && !isAbsolute(child) && child.split(sep)[0] !== '..';
}
const codexPackageSchema = z.object({
  version: z.string().regex(stableVersion),
  target: z.literal(packageTarget),
});

async function packagedCodexVersion(root: string) {
  for (const binary of ['codex', ...helpers]) {
    if (!(await isLocalExecutableFile(join(root, 'bin', executableName(binary))))) return undefined;
  }
  const manifest = await readLocalConfigText(join(root, 'codex-package.json'), {
    optional: true,
    maxBytes: 4096,
  });
  if (!manifest) return undefined;
  try {
    return codexPackageSchema.safeParse(JSON.parse(manifest)).data?.version;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Persist the bundled payload before selecting it, and reuse it in an App without a payload. */
export async function resolveBundledCodex(
  directory: string,
  resources: string,
  onProgress?: (progress: CodexUpdateProgress) => void,
) {
  const text = await readLocalConfigText(join(resources, 'codex-distribution.json'), {
    optional: true,
    maxBytes: 4096,
  });
  const distribution = text === undefined ? undefined : distributionSchema.parse(JSON.parse(text));
  const bundled = distribution?.mode === 'bundled';
  if (distribution && !bundled) return undefined;
  const helperRoot = helperCodexRoot(directory);
  const source = join(resources, 'codex-cli');
  const roots = [helperRoot, ...(bundled ? [join(directory, 'codex-cli')] : [])];
  const versions = (
    await Promise.all(
      roots.map(async (root) =>
        (await listDirectories(root))
          .filter((version) => stableVersion.test(version))
          .map((version) => ({ root: join(root, version), version })),
      ),
    )
  ).flat();
  if (!bundled && !versions.length) return undefined;
  const settings = await prepareDesktop(directory, resources);
  const managedPath = [source, helperRoot, join(directory, 'codex-cli')].some((root) =>
    insideCodexRoot(root, settings.codexPath),
  );
  if (settings.codexPath && !managedPath && settings.chosenCodexPath === settings.codexPath)
    return settings.codexPath;
  if (
    !bundled &&
    settings.codexPath &&
    !insideCodexRoot(helperRoot, settings.codexPath) &&
    (await isLocalExecutableFile(settings.codexPath))
  )
    return settings.codexPath;

  versions.sort((left, right) =>
    right.version.localeCompare(left.version, 'en', { numeric: true }),
  );
  const selected = versions.find(
    ({ root }) => relative(join(root, 'bin', binaryName), settings.codexPath) === '',
  );
  let current: (typeof versions)[number] | undefined;
  for (const candidate of new Set(selected ? [selected, ...versions] : versions)) {
    if (insideCodexRoot(source, settings.codexPath) && !insideCodexRoot(helperRoot, candidate.root))
      continue;
    if ((await packagedCodexVersion(candidate.root)) !== candidate.version) continue;
    current = candidate;
    break;
  }

  let command = current && join(current.root, 'bin', binaryName);
  if (
    bundled &&
    (!current || !distribution.version || needsUpdate(current.version, distribution.version))
  ) {
    try {
      const version = await packagedCodexVersion(source);
      if (!version || (distribution.version && distribution.version !== version))
        throw new Error('desktop_codex_repair_required');
      if (!current || needsUpdate(current.version, version)) {
        onProgress?.({ phase: 'installing' });
        const target = join(helperRoot, version);
        await installPrivateDirectory(target, async (stage) => {
          await copyInstallPayload(source, stage);
          if (
            (await packagedCodexVersion(stage)) !== version ||
            (current &&
              !(await isUsableCodex(join(stage, 'bin', binaryName), version, installProbeTimeout)))
          )
            throw new Error('desktop_codex_repair_required');
        });
        command = join(target, 'bin', binaryName);
      }
    } catch (error) {
      if (!command) throw error;
      console.error(
        'desktop_codex_bundled_upgrade_failed',
        error instanceof Error ? error.name : 'Unknown',
      );
    }
  }
  if (!command) return undefined;
  const latest = await readDesktopSettings(directory);
  if (latest.codexPath === command) return command;
  if (
    latest.codexPath !== settings.codexPath ||
    latest.chosenCodexPath !== settings.chosenCodexPath
  )
    return latest.codexPath || undefined;
  await saveDetectedCodex(directory, resources, command);
  return command;
}

async function distributionChecksum(url: string, required: boolean) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error('checksum_unavailable');
    const text = await response.text();
    const value = text.length <= 4096 ? /^\s*([a-f0-9]{64})(?:\s|$)/i.exec(text)?.[1] : undefined;
    if (!value) throw new Error('checksum_invalid');
    return value.toLowerCase();
  } catch (cause) {
    if (required) throw new CodexReleaseInstallError('desktop_codex_update_integrity', { cause });
    return undefined;
  }
}

/** Only the distribution launcher enables this opt-in package distribution. */
export async function prepareDistributedCodex(
  directory: string,
  resources: string,
  localCandidates: string[],
  onProgress?: (progress: CodexUpdateProgress) => void,
) {
  const text = await readLocalConfigText(join(resources, 'codex-distribution.json'), {
    optional: true,
    maxBytes: 4096,
  });
  if (text === undefined) return (await resolveBundledCodex(directory, resources)) ?? null;
  const distribution = distributionSchema.parse(JSON.parse(text));
  if (distribution.mode === 'bundled') return resolveBundledCodex(directory, resources, onProgress);
  const settings = await prepareDesktop(directory, resources);
  let command = await localCodexForRepair(
    directory,
    settings.codexPath,
    localCandidates,
    installProbeTimeout,
  );
  if (!command) {
    if (!supported) throw new Error('desktop_codex_update_unsupported');
    let failure: Error = new Error('desktop_codex_release_unavailable');
    const urls = distribution.downloadURL
      ? [distribution.downloadURL, ...(distribution.fallbackURLs ?? [])]
      : [];
    for (const url of urls) {
      onProgress?.({ phase: 'checking' });
      try {
        const sha256 =
          distribution.sha256 ??
          (await distributionChecksum(
            distribution.shaURL ?? url + '.sha',
            Boolean(distribution.shaURL),
          ));
        command = await withPrivateTempDirectory(async (scratch) => {
          const archive = join(scratch, 'codex.tar.gz');
          const total = await downloadSize(
            { source: 'openai', version: distribution.version ?? '0.0.0', sha256: sha256 ?? '' },
            url,
          );
          await transferArchive(url, archive, total, onProgress);
          onProgress?.({ phase: 'verifying' });
          if ((await localFileSize(archive)) !== total)
            throw new CodexReleaseInstallError('desktop_codex_update_integrity');
          const digest = await hashLocalFile(archive, 'sha256', 'hex');
          if (sha256 && sha256 !== digest)
            throw new CodexReleaseInstallError('desktop_codex_update_integrity');
          const manifest = z
            .object({
              version: z.string().regex(stableVersion),
              target: z.literal(packageTarget),
            })
            .parse(
              JSON.parse(
                (
                  await exec(systemTool('tar'), ['-xOf', archive, 'codex-package.json'], {
                    timeout: 30_000,
                    windowsHide: true,
                  })
                ).stdout,
              ),
            );
          if (distribution.version && manifest.version !== distribution.version)
            throw new CodexReleaseInstallError('desktop_codex_update_version_mismatch');
          return installRelease(
            directory,
            { source: 'openai', version: manifest.version, size: total, sha256: digest },
            onProgress,
            url,
            archive,
          );
        });
        break;
      } catch (error) {
        if (!(error instanceof CodexReleaseInstallError)) throw error;
        if (error.message !== 'desktop_codex_download_failed' && url === urls.at(-1)) throw error;
        failure = error;
      }
    }
    if (!command)
      for (const source of sources) {
        onProgress?.({ phase: 'checking' });
        const release = await fetchRelease(directory, source, distribution.version);
        if (!release) continue;
        try {
          command = await installRelease(directory, release, onProgress);
          break;
        } catch (error) {
          if (!(error instanceof CodexReleaseInstallError)) throw error;
          failure = error;
        }
      }
    if (!command) throw failure;
  }
  if ((await readDesktopSettings(directory)).codexPath !== settings.codexPath)
    throw new Error('desktop_codex_update_configuration_changed');
  if (command !== settings.codexPath) await saveDetectedCodex(directory, resources, command);
  return command;
}

const devConfigSchema = z.looseObject({
  profiles: z.array(
    z.looseObject({
      kind: z.string(),
      profileId: z.string().optional(),
      command: z.string().optional(),
      commandArgs: z.array(z.string()).optional(),
      codexHome: z.string().optional(),
      reuseLocalCodexLogin: z.boolean().optional(),
    }),
  ),
});

async function readDevConfig(profileFile: string, managedRoot?: string) {
  if (managedRoot && resolve(profileFile) !== profileFile)
    throw new Error('desktop_codex_update_configuration_changed');
  const content = managedRoot
    ? await readWorkspaceText(managedRoot, relative(managedRoot, profileFile))
    : await readLocalConfigText(profileFile);
  return devConfigSchema.parse(JSON.parse(content ?? ''));
}

async function resolveDevCodexCommand(profileFile: string, command: string) {
  const candidates =
    isAbsolute(command) || command.includes('/') || (windows && command.includes('\\'))
      ? [resolve(dirname(profileFile), command)]
      : (process.env.PATH ?? '')
          .split(delimiter)
          .filter(isAbsolute)
          .map((dir) => join(dir, windows && command === 'codex' ? binaryName : command));
  for (const candidate of candidates) {
    if (await isLocalExecutableFile(candidate)) return candidate;
  }
  return '';
}

export async function devCodexCliStatus(
  directory: string,
  profileFile: string,
  managedRoot?: string,
) {
  const config = await readDevConfig(profileFile, managedRoot);
  const profiles = config.profiles.filter((p) => p.kind === 'codex');
  const commands = new Set(profiles.map((p) => p.command ?? 'codex'));
  let cliAvailability: CodexCliAvailability = commands.size === 1 ? 'unavailable' : 'unknown';
  const [command] = commands;
  const path =
    commands.size === 1 && command ? await resolveDevCodexCommand(profileFile, command) : '';
  const currentVersion = commands.size === 1 ? await versionForStatus(path) : undefined;
  const [profile] = profiles;
  let loginStatus: CodexLoginStatus = 'unknown';
  if (path && currentVersion && profile) {
    cliAvailability = (await canStartAppServer(
      path,
      probeTimeout,
      profiles.length === 1 ? profile.commandArgs : undefined,
    ))
      ? 'available'
      : 'unavailable';
    // 多个配置共用 CLI 时，只有认证目录和启动参数一致才能展示同一登录结果。
    const sameLogin = profiles.every(
      (p) =>
        p.codexHome === profile.codexHome &&
        Boolean(p.reuseLocalCodexLogin) === Boolean(profile.reuseLocalCodexLogin) &&
        JSON.stringify(p.commandArgs ?? []) === JSON.stringify(profile.commandArgs ?? []),
    );
    if (sameLogin) {
      loginStatus = await profileLoginStatus(
        path,
        profile.codexHome ? resolve(dirname(profileFile), profile.codexHome) : undefined,
        profile.reuseLocalCodexLogin === true,
        profile.commandArgs,
      );
    }
  }
  const release = supported ? await releaseForStatus(directory) : null;
  const managed = Boolean(managedRoot) && profiles.length === 1 && supported;
  return {
    currentVersion,
    cliAvailability,
    loginStatus,
    recommendedVersion: release?.recommendedVersion ?? null,
    latestVersionIsCached: release?.latestVersionIsCached ?? false,
    canUpdate:
      managed &&
      cliAvailability === 'available' &&
      !!release?.release &&
      needsUpdate(currentVersion, release.release.version),
    canRepair: managed && cliAvailability === 'unavailable',
    helperFailures: [],
    restartRequired: false,
  };
}

export async function codexCliStatus(directory: string, runningPath: string) {
  const settings = await readDesktopSettings(directory);
  const [currentVersion, { release, recommendedVersion, latestVersionIsCached }, helperFailures] =
    await Promise.all([
      versionForStatus(runningPath),
      supported
        ? releaseForStatus(directory)
        : { release: null, recommendedVersion: null, latestVersionIsCached: false },
      codexHelperFailures(runningPath),
    ]);
  const nextPath =
    windows && !(settings.codexPath === runningPath && typeof currentVersion === 'string')
      ? await findWindowsCodex(settings.codexPath)
      : settings.codexPath;
  const restartRequired =
    Boolean(nextPath) && nextPath !== runningPath && (windows || (await isUsableCodex(nextPath)));
  const healthy =
    typeof currentVersion === 'string' &&
    helperFailures.length === 0 &&
    (await canStartAppServer(runningPath));
  const cliAvailability: CodexCliAvailability = healthy ? 'available' : 'unavailable';
  const local = settings.isolatedCodexHome ? await readLocalCodexLogin() : undefined;
  const loginStatus: CodexLoginStatus =
    settings.isolatedCodexHome && settings.reuseLocalCodexLogin
      ? local &&
        (!settings.localCodexAccountKey || settings.localCodexAccountKey === local.accountKey)
        ? 'localChatgpt'
        : 'signedOut'
      : typeof currentVersion === 'string'
        ? await codexLoginStatus(
            runningPath,
            settings.isolatedCodexHome ? join(directory, 'codex-home') : undefined,
          )
        : 'unknown';
  return {
    currentVersion,
    cliAvailability,
    loginStatus,
    runningPath,
    pendingPath: windows && restartRequired ? nextPath : undefined,
    accountManageable: settings.isolatedCodexHome === true,
    localAccountKey: local?.accountKey,
    accountChangePending: Boolean(
      await readLocalConfigText(join(directory, 'codex-account-change.json'), { optional: true }),
    ),
    recommendedVersion,
    latestVersionIsCached,
    restartRequired,
    helperFailures: runningPath ? helperFailures : [],
    canRepair: supported && !restartRequired && !healthy,
    canUpdate:
      !!release && !restartRequired && healthy && needsUpdate(currentVersion, release.version),
  };
}

async function downloadSize(release: Release, url: string) {
  if (release.size !== undefined) return release.size;
  // The OpenAI channel manifest provides the digest but omits the archive length.
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      redirect: 'error',
      signal: AbortSignal.timeout(7_000),
    });
    if (!response.ok) throw new Error('Codex archive HEAD request failed: ' + response.status);
    return releaseSize.parse(Number(response.headers.get('content-length')));
  } catch (error) {
    throw new CodexReleaseInstallError('desktop_codex_download_failed', { cause: error });
  }
}

function validateCodexUpdate(expectedVersion: string | null) {
  if (!supported) throw new Error('desktop_codex_update_unsupported');
  if (expectedVersion !== null && !stableVersion.test(expectedVersion))
    throw new Error('desktop_codex_version_invalid');
}

async function selectCodexRelease(
  directory: string,
  expectedVersion: string | null,
  onProgress?: (progress: CodexUpdateProgress) => void,
  installed?: { codexPath: string; localCandidates: string[] },
) {
  onProgress?.({ phase: 'checking' });
  let command: string | undefined;
  let foundRelease = false;
  let failure: Error = new Error('desktop_codex_release_unavailable');
  for (const source of [...sources, 'cache'] as const) {
    // An already selected update can still use its verified metadata if both lookups fail.
    if (source === 'cache' && (foundRelease || expectedVersion === null)) break;
    const release =
      source === 'cache'
        ? await cachedRelease(directory)
        : await fetchRelease(
            directory,
            source,
            foundRelease ? (expectedVersion ?? undefined) : undefined,
          );
    if (!release) continue;
    if (expectedVersion !== null && release.version !== expectedVersion) {
      if (source === 'cache') continue;
      throw new Error('desktop_codex_release_changed');
    }
    if (expectedVersion !== null && !foundRelease && installed) {
      const { codexPath } = installed;
      const currentVersion = await versionForStatus(codexPath);
      if (typeof currentVersion === 'string' && !needsUpdate(currentVersion, release.version))
        return codexPath;
      if (
        typeof currentVersion !== 'string' ||
        (await codexHelperFailures(codexPath)).length ||
        !(await canStartAppServer(codexPath))
      )
        throw new Error('desktop_codex_repair_required');
    }
    foundRelease = true;
    try {
      command = await installRelease(directory, release, onProgress);
      break;
    } catch (error) {
      if (!(error instanceof CodexReleaseInstallError)) throw error;
      failure = error;
      onProgress?.({ phase: 'checking' });
    }
  }
  if (!command && expectedVersion === null && installed)
    command = await localCodexForRepair(directory, installed.codexPath, installed.localCandidates);
  if (!command) throw failure;
  return command;
}

export async function updateCodexCli(
  directory: string,
  resources: string,
  expectedVersion: string | null,
  onProgress?: (progress: CodexUpdateProgress) => void,
  { setup = false, localCandidates = [] }: { setup?: boolean; localCandidates?: string[] } = {},
) {
  validateCodexUpdate(expectedVersion);
  const { codexPath } = await readDesktopSettings(directory);
  const command = await selectCodexRelease(directory, expectedVersion, onProgress, {
    codexPath,
    localCandidates,
  });
  if (setup) return command;
  if ((await readDesktopSettings(directory)).codexPath !== codexPath)
    throw new Error('desktop_codex_update_configuration_changed');
  if (command !== codexPath) await saveDetectedCodex(directory, resources, command);
  return command;
}

export async function updateDevCodexCli(
  directory: string,
  profileFile: string,
  managedRoot: string,
  expectedVersion: string | null,
  onProgress?: (progress: CodexUpdateProgress) => void,
) {
  validateCodexUpdate(expectedVersion);
  const config = await readDevConfig(profileFile, managedRoot);
  const profiles = config.profiles.filter((p) => p.kind === 'codex');
  const [original] = profiles;
  if (!original || profiles.length !== 1)
    throw new Error('desktop_codex_update_configuration_changed');
  const oldPath = await resolveDevCodexCommand(profileFile, original.command ?? 'codex');
  const current = await versionForStatus(oldPath);
  if (
    current &&
    (expectedVersion === null || !needsUpdate(current, expectedVersion)) &&
    (await canStartAppServer(oldPath, probeTimeout, original.commandArgs))
  )
    return { path: oldPath, changed: false };
  const path = await selectCodexRelease(directory, expectedVersion, onProgress);
  if (
    original.commandArgs?.length &&
    !(await canStartAppServer(path, installProbeTimeout, original.commandArgs))
  )
    throw new Error('desktop_codex_app_server_unavailable');

  // 下载期间允许修改其他执行器或登录配置，只在原配置仍指向同一命令时切换。
  await readDevConfig(profileFile, managedRoot);
  await updatePrivateTextFile(profileFile, (text) => {
    const latest = devConfigSchema.parse(JSON.parse(text ?? ''));
    const targets = latest.profiles.filter((p) => p.kind === 'codex');
    const [target] = targets;
    if (
      !target ||
      targets.length !== 1 ||
      target.profileId !== original.profileId ||
      target.command !== original.command ||
      JSON.stringify(target.commandArgs) !== JSON.stringify(original.commandArgs)
    )
      throw new Error('desktop_codex_update_configuration_changed');
    target.command = path;
    return JSON.stringify(latest, null, 2) + '\n';
  });
  return { path, changed: true };
}

async function transferArchive(
  url: string,
  archive: string,
  totalBytes: number,
  onProgress?: (progress: CodexUpdateProgress) => void,
) {
  const reportDownload = (receivedBytes: number) =>
    onProgress?.({ phase: 'downloading', receivedBytes, totalBytes });
  reportDownload(0);
  let downloading = true;
  const download = exec(
    systemTool('curl'),
    [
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
      '--max-time',
      '600',
      '--max-filesize',
      String(totalBytes),
      '--output',
      archive,
      url,
    ],
    { timeout: 605_000, windowsHide: true },
  ).finally(() => {
    downloading = false;
  });
  const trackBytes = async () => {
    if (!onProgress) return;
    let received = 0;
    while (downloading) {
      await delay(250);
      if (!downloading) break;
      const size = await localFileSize(archive);
      if (size !== null && size > received && size < totalBytes) {
        received = size;
        reportDownload(received);
      }
    }
  };
  const [transfer, progress] = await Promise.allSettled([download, trackBytes()]);
  if (transfer.status === 'rejected')
    throw new CodexReleaseInstallError('desktop_codex_download_failed', {
      cause: transfer.reason,
    });
  if (progress.status === 'rejected') throw progress.reason;
}

async function installRelease(
  directory: string,
  release: Release,
  onProgress?: (progress: CodexUpdateProgress) => void,
  archiveURL?: string,
  verifiedArchive?: string,
) {
  const target = codexDirectory(directory, release.version);
  const command = join(target, 'bin', binaryName);
  if (!(await isUsableCodex(command, release.version))) {
    const url = archiveURL ?? releaseUrl(release.source, release.version);
    const totalBytes = await downloadSize(release, url);
    await installPrivateDirectory(target, async (stage, scratch) => {
      const archive = verifiedArchive ?? join(scratch, 'codex.tar.gz');
      if (!verifiedArchive) await transferArchive(url, archive, totalBytes, onProgress);
      if ((await localFileSize(archive)) !== totalBytes)
        throw new CodexReleaseInstallError('desktop_codex_update_integrity');
      onProgress?.({ phase: 'downloading', receivedBytes: totalBytes, totalBytes });
      onProgress?.({ phase: 'verifying' });
      if ((await hashLocalFile(archive, 'sha256', 'hex')) !== release.sha256)
        throw new CodexReleaseInstallError('desktop_codex_update_integrity');
      onProgress?.({ phase: 'installing' });
      await exec(systemTool('tar'), ['-xzf', archive, '-C', stage], {
        timeout: windows ? 120_000 : 30_000,
        windowsHide: true,
      });
      const staged = join(stage, 'bin', binaryName);
      if ((await versionForStatus(staged, installProbeTimeout)) !== release.version)
        throw new CodexReleaseInstallError('desktop_codex_update_version_mismatch');
      const [appServerReady, failedHelpers] = await Promise.all([
        canStartAppServer(staged, installProbeTimeout),
        codexHelperFailures(staged, installProbeTimeout),
      ]);
      if (!appServerReady)
        throw new CodexReleaseInstallError('desktop_codex_app_server_unavailable');
      if (failedHelpers.length)
        throw new CodexReleaseInstallError('desktop_codex_update_helpers_missing');
    });
  }
  return command;
}
