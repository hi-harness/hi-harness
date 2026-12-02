import { z } from 'zod';
import { readLocalCodexLogin } from '@hh/credentials';
import type { CodexInstallationStatus } from '@hh/contracts';
import { readLocalConfigText, writePrivateTextFile } from '@hh/fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, basename } from 'node:path';
import {
  hashLocalFile,
  installPrivateDirectory,
  isLocalExecutableFile,
  isLocalRegularFile,
  listDirectories,
} from '@hh/fs';
import { selectedHarnesses } from '@hh/harness-adapter';
import {
  packagedCodexVersion,
  releaseForStatus,
  codexLoginStatus,
  needsUpdate,
  validateCodexUpdate,
  distributionCodex,
  findWindowsCodex,
  isUsableCodex,
  selectCodexRelease,
  supported,
  systemTool,
} from './codex.js';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const platform = (windows ? 'windows' : process.platform) + '-' + process.arch;
export const harnessKinds = ['pi', 'codex', 'opencode', 'openclaw'] as const;
export type InstallKind = (typeof harnessKinds)[number];
type Entry = { command: string; args: string[] };
const direct = (command: string): Entry => ({ command, args: [] });
const versions = { pi: '1.5.2', opencode: '1.19.5', openclaw: '2026.10.9' };
const piHashes: Record<string, string> = {
  'darwin-arm64': '56b5e194d485ced555667b8ba3276157a8272e9ecde9e001e428af80985bdd9b',
  'darwin-x64': 'f997a088613514ac97d913aeea7642094d84fe6d46854ff7e64e2c12e536dc50',
  'linux-arm64': '42805cd5615952fcbbfc9c56b04f8feb84395134952e169a6cdc8d7676975666',
  'linux-x64': '811c6f2c9e7aaee252b5404252e556fb713aa209c1f7f924226aa77d4ef70cb5',
  'windows-arm64': 'e83404bc5a6003ac950683edd9b6cf499dac91ec890d8439a8c32528de534a77',
  'windows-x64': 'e6adb8cb8c84eca14391ad24b363de9d2be98a89ca3ba3fdee1fa4de32b7f2e8',
};

function managedEntry(kind: Exclude<InstallKind, 'codex'>, root: string): Entry {
  if (kind === 'pi') return direct(join(root, 'pi', windows ? 'pi.exe' : 'pi'));
  if (kind === 'opencode')
    return direct(join(root, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'));
  const modules = join(root, 'node_modules');
  return {
    command: join(root, 'runtime', 'node_modules', 'node', 'bin', windows ? 'node.exe' : 'node'),
    args: [join(modules, 'openclaw', 'openclaw.mjs')],
  };
}

async function fetchArchive(
  url: string,
  archive: string,
  hash: string,
  algorithm: 'sha256' | 'sha512',
) {
  await exec(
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
      '--retry',
      '2',
      '--max-time',
      '600',
      '--output',
      archive,
      url,
    ],
    { timeout: 900000, windowsHide: true },
  );
  if ((await hashLocalFile(archive, algorithm, algorithm === 'sha256' ? 'hex' : 'base64')) !== hash)
    throw new Error('harness_install_integrity');
}

async function installPackage(kind: Exclude<InstallKind, 'codex'>, stage: string, scratch: string) {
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
      hash,
      'sha256',
    );
    await exec(systemTool('tar'), ['-xf', archive, '-C', stage], { windowsHide: true });
    return;
  }
  // A packaged Runtime can supply Node without npm. Bootstrap the official installer in scratch.
  const archive = join(scratch, 'npm.tgz');
  await fetchArchive(
    'https://registry.npmjs.org/npm/-/npm-11.9.0.tgz',
    archive,
    'BBZoU926FCypj4b7V7ElinxsWcy4Kss88UG3ejFYmKyq7Uc5XnT34Me2nEhgCOaL5qY4HvGu5aI92C4OYd7NaA==',
    'sha512',
  );
  await exec(systemTool('tar'), ['-xf', archive, '-C', scratch], { windowsHide: true });
  const npm = join(scratch, 'package/bin/npm-cli.js');
  async function installWith(node: string, prefix: string, packages: string[]) {
    await exec(node, [npm, 'install', '--no-audit', '--no-fund', '--prefix', prefix, ...packages], {
      cwd: scratch,
      env: { ...process.env, PATH: dirname(node) + delimiter + (process.env.PATH ?? '') },
      timeout: 900000,
      windowsHide: true,
      maxBuffer: 4000000,
    });
  }
  if (kind === 'opencode')
    await installWith(process.execPath, stage, ['opencode-ai@' + versions.opencode]);
  else {
    // npm can replace binaries in its target tree during lifecycle scripts. Keep Node outside it.
    await installWith(process.execPath, join(stage, 'runtime'), ['node@24.22.1']);
    await installWith(managedEntry('openclaw', stage).command, stage, [
      'openclaw@' + versions.openclaw,
    ]);
  }
}

export async function probeHarness(kind: InstallKind, entry: Entry) {
  if (kind === 'codex' && !entry.args.length && !(await isUsableCodex(entry.command))) return;
  try {
    const result = await exec(entry.command, [...entry.args, '--version'], {
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 65536,
    });
    const version = /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/.exec(result.stdout)?.[0];
    if (!version) return;
    if (kind === 'pi' || kind === 'opencode' || kind === 'openclaw') {
      const args =
        kind === 'pi' ? ['--help'] : [kind === 'opencode' ? 'serve' : 'gateway', '--help'];
      const help = await exec(entry.command, [...entry.args, ...args], {
        timeout: 15000,
        windowsHide: true,
        maxBuffer: 512000,
      });
      if (!(help.stdout + help.stderr).includes(kind === 'pi' ? 'rpc' : args[0]!)) return;
    }
    return version;
  } catch {
    return;
  }
}

export function createHarnessInstallations(directory: string, resources: string) {
  const selectionFile = join(directory, 'harnesses', 'codex-entry.json');
  async function settings() {
    const value = await readLocalConfigText(join(directory, 'desktop-settings.json'), {
      optional: true,
    });
    return z
      .object({
        chosenCodexPath: z.string().optional(),
        codexPath: z.string().optional(),
        isolatedCodexHome: z.boolean().optional(),
        reuseLocalCodexLogin: z.boolean().optional(),
        localCodexAccountKey: z.string().optional(),
      })
      .parse(JSON.parse(value ?? '{}'));
  }
  const root = (kind: Exclude<InstallKind, 'codex'>) =>
    join(directory, 'harnesses', 'tools', kind + '-' + versions[kind] + '-managed');
  async function* candidates(kind: InstallKind): AsyncGenerator<Entry> {
    if (kind === 'codex') {
      const saved = await settings();
      const preference = JSON.parse(
        (await readLocalConfigText(selectionFile, { optional: true })) ?? 'null',
      );
      for (const candidate of [preference, saved.chosenCodexPath, saved.codexPath])
        if (typeof candidate === 'string' && isAbsolute(candidate)) yield direct(candidate);
      for (const installRoot of [
        join(directory, 'codex-cli'),
        join(directory, 'HH Helper', 'codex-cli'),
      ]) {
        for (const version of (await listDirectories(installRoot))
          .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
          .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })))
          yield direct(join(installRoot, version, 'bin', windows ? 'codex.exe' : 'codex'));
      }
      const bundled = join(resources, 'codex-cli');
      if (await packagedCodexVersion(bundled))
        yield direct(join(bundled, 'bin', windows ? 'codex.exe' : 'codex'));
    } else {
      yield managedEntry(kind, root(kind));
      const legacy = join(directory, 'harnesses/tools');
      if (kind === 'opencode') yield direct(join(legacy, 'opencode-1.19.5/bin/opencode'));
      if (kind === 'openclaw')
        yield {
          command: join(legacy, 'openclaw-2026.10.9/node-v24.22.1-darwin-arm64/bin/node'),
          args: [join(legacy, 'openclaw-2026.10.9/node_modules/openclaw/openclaw.mjs')],
        };
    }
    const home = homedir();
    const dirs = [
      ...(process.env.PATH ?? '').split(delimiter),
      join(home, '.local/bin'),
      join(home, 'Library/pnpm'),
      join(home, '.bun/bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    for (const dir of new Set(dirs.filter(isAbsolute))) {
      yield direct(join(dir, windows ? kind + '.exe' : kind));
      if (windows && kind === 'openclaw')
        yield {
          command: process.execPath,
          args: [join(dir, 'node_modules/openclaw/openclaw.mjs')],
        };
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
      const shell = await exec('/bin/zsh', ['-lic', 'command -v ' + kind], {
        timeout: 5000,
        maxBuffer: 16384,
      }).catch(() => undefined);
      const path = shell?.stdout.trim().split('\n').at(-1);
      if (path && isAbsolute(path) && basename(path) === kind) yield direct(path);
      if (kind === 'codex')
        for (const apps of ['/Applications', join(home, 'Applications')])
          for (const app of ['Codex.app', 'ChatGPT.app'])
            yield direct(
              join(apps, app, 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
            );
    }
  }
  async function discover(kind: InstallKind) {
    if (!selectedHarnesses().includes(kind)) return;
    for await (const entry of candidates(kind)) {
      if (
        !(await isLocalExecutableFile(entry.command)) ||
        (entry.args[0] && !(await isLocalRegularFile(entry.args[0])))
      )
        continue;
      const version = await probeHarness(kind, entry);
      if (version) return { ...entry, version };
    }
  }
  const pending = new Map<
    InstallKind,
    Promise<NonNullable<Awaited<ReturnType<typeof discover>>>>
  >();
  async function install(kind: InstallKind) {
    if (!selectedHarnesses().includes(kind)) throw new Error('harness_unavailable');
    const current = await discover(kind);
    if (current) return current;
    if (kind === 'codex') {
      const command = await distributionCodex(directory, resources, { codexPath: '' }, []);
      if (!command) {
        if (!supported) throw new Error('harness_install_unsupported');
        await selectCodexRelease(directory, null);
      }
    } else {
      await installPrivateDirectory(root(kind), async (stage, scratch) => {
        await installPackage(kind, stage, scratch);
        if (!(await probeHarness(kind, managedEntry(kind, stage))))
          throw new Error('harness_install_probe_failed');
      });
    }
    const result = await discover(kind);
    if (!result) throw new Error('harness_install_probe_failed');
    return result;
  }
  async function codexCandidates() {
    const all = new Set<string>();
    for await (const entry of candidates('codex')) {
      if (
        !all.has(entry.command) &&
        !entry.args.length &&
        (await isLocalExecutableFile(entry.command)) &&
        (await isUsableCodex(entry.command))
      )
        all.add(entry.command);
    }
    return [...all];
  }
  return {
    async codexStatus(): Promise<CodexInstallationStatus> {
      const [selected, all, config, release] = await Promise.all([
        discover('codex'),
        codexCandidates(),
        settings(),
        releaseForStatus(directory),
      ]);
      const local = config.isolatedCodexHome ? await readLocalCodexLogin() : undefined;
      const loginStatus =
        config.reuseLocalCodexLogin && config.isolatedCodexHome
          ? local &&
            (!config.localCodexAccountKey || config.localCodexAccountKey === local.accountKey)
            ? 'localChatgpt'
            : 'signedOut'
          : selected
            ? await codexLoginStatus(
                selected.command,
                config.isolatedCodexHome ? join(directory, 'codex-home') : undefined,
              )
            : 'unknown';
      return {
        requiresLocalLogin: !(await isLocalRegularFile(join(resources, 'codex-distribution.json'))),
        canApplyCodex: true,
        runningPath: selected?.command ?? '',
        candidates: all,
        currentVersion: selected?.version ?? null,
        cliAvailability: selected ? 'available' : 'unavailable',
        loginStatus,
        accountManageable: config.isolatedCodexHome === true,
        preferLocalAccount: config.reuseLocalCodexLogin === undefined,
        ...(local ? { localAccountKey: local.accountKey } : {}),
        recommendedVersion: release.recommendedVersion,
        latestVersionIsCached: release.latestVersionIsCached,
        canRepair: supported && !selected,
        canUpdate:
          !!selected && !!release.release && needsUpdate(selected.version, release.release.version),
        helperFailures: [],
        restartRequired: false,
      };
    },
    async selectCodex(path: string) {
      if (!(await codexCandidates()).includes(path)) throw new Error('harness_unknown_entry');
      await writePrivateTextFile(selectionFile, JSON.stringify(path));
    },
    async updateCodex(version: string) {
      validateCodexUpdate(version);
      const path = await selectCodexRelease(directory, version);
      await writePrivateTextFile(selectionFile, JSON.stringify(path));
    },
    discover,
    install(kind: InstallKind) {
      let task = pending.get(kind);
      if (!task) {
        task = install(kind).finally(() => pending.delete(kind));
        pending.set(kind, task);
      }
      return task;
    },
  };
}
