import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isLocalRegularFile, readTextFile } from '@hi-harness/fs';

const exec = promisify(execFile);
export const mimoCliVersion = '0.1.15';

// Match @mimo-ai/cli 0.1.15 (packages/opencode/bin/mimo). Only try fallbacks
// that can run on this CPU and libc, even when a previous package is present.
const host = {
  systemRoot: process.env.SystemRoot,
  alpine: () => isLocalRegularFile('/etc/alpine-release'),
  cpuInfo: () => readTextFile('/proc/cpuinfo'),
  async command(file: string, args: string[]) {
    const { stdout, stderr } = await exec(file, args, {
      windowsHide: true,
      timeout: 3000,
      maxBuffer: 65536,
    });
    return (stdout + stderr).trim();
  },
};

async function linuxLibc(probe: typeof host) {
  if (await probe.alpine().catch(() => false)) return 'musl';
  // musl ldd can write its version to stderr and exit nonzero.
  const version = await probe
    .command('/usr/bin/ldd', ['--version'])
    .catch((error: unknown) =>
      error instanceof Error && 'stderr' in error && typeof error.stderr === 'string'
        ? error.stderr
        : '',
    );
  if (/musl/i.test(version)) return 'musl';
  if (/glibc|gnu libc|gnu c library/i.test(version)) return 'glibc';
  return undefined;
}

async function supportsAvx2(platform: string, probe: typeof host) {
  if (platform === 'linux') return /(^|\s)avx2(\s|$)/i.test(await probe.cpuInfo());
  if (platform === 'darwin')
    return (await probe.command('/usr/sbin/sysctl', ['-n', 'hw.optional.avx2_0'])) === '1';
  if (!probe.systemRoot) return false;
  const powershell = join(probe.systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = await probe.command(powershell, [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `(Add-Type -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool IsProcessorFeaturePresent(int feature);' -Name CPU -Namespace MiMo -PassThru)::IsProcessorFeaturePresent(40)`,
  ]);
  return /^(true|1)$/i.test(result);
}

export async function mimoRelease(platform: string, arch: string, probe = host) {
  if (!['linux', 'darwin', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch))
    return undefined;
  const libc = platform === 'linux' ? await linuxLibc(probe) : '';
  if (libc === undefined) return undefined;
  const base = '@mimo-ai/mimocode-' + (platform === 'win32' ? 'windows' : platform) + '-' + arch;
  const suffix = libc === 'musl' ? '-musl' : '';
  const avx2 = arch === 'x64' && (await supportsAvx2(platform, probe).catch(() => false));
  const baseline = base + '-baseline' + suffix;
  const name = arch === 'x64' && !avx2 ? baseline : base + suffix;
  const binary = platform === 'win32' ? 'mimo.exe' : 'mimo';
  function command(root: string, pkg: string) {
    return join(root, 'node_modules', pkg, 'bin', binary);
  }
  return {
    async install(
      root: string,
      installWith: (node: string, prefix: string, packages: string[]) => Promise<void>,
    ) {
      await installWith(process.execPath, root, [name + '@' + mimoCliVersion]);
      return command(root, name);
    },
    *entries(root: string) {
      yield command(root, name);
      if (avx2) yield command(root, baseline);
    },
  };
}
