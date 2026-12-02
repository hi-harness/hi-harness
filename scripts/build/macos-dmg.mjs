import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [source, appName, destination] = process.argv.slice(2);
if (process.platform !== 'darwin' || process.argv.length !== 5)
  throw new Error('Usage: node macos-dmg.mjs <staged-volume> <app-name> <output.dmg>');
const run = (command, args) => {
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status ?? result.signal})`);
};
const volume = resolve(source);
const output = resolve(destination);
await mkdir(join(volume, '.background'), { recursive: true });
await mkdir(dirname(output), { recursive: true });
const work = await mkdtemp(join(dirname(output), '.dmg-layout-'));
const raw = join(work, 'writable.dmg');
const mount = join('/Volumes', basename(work).replace(/^\./, ''));
let mounted = false;
try {
  const renderer = join(work, 'render-background');
  run('swiftc', [
    fileURLToPath(
      new URL('../../apps/desktop/branding/render-dmg-background.swift', import.meta.url),
    ),
    '-framework',
    'AppKit',
    '-o',
    renderer,
  ]);
  run(renderer, [join(volume, '.background/install.png'), appName]);
  run('/usr/bin/hdiutil', [
    'create',
    '-volname',
    appName,
    '-srcfolder',
    volume,
    '-format',
    'UDRW',
    raw,
  ]);
  run('/usr/bin/hdiutil', [
    'attach',
    '-readwrite',
    '-noverify',
    '-nobrowse',
    '-noautoopen',
    '-mountpoint',
    mount,
    raw,
  ]);
  mounted = true;
  try {
    run('swift', [
      'run',
      '--package-path',
      fileURLToPath(new URL('./dmg-layout', import.meta.url)),
      '--disable-automatic-resolution',
      'DMGLayout',
      mount,
      appName,
    ]);
  } finally {
    run('/usr/bin/hdiutil', ['detach', mount]);
    mounted = false;
  }
  run('/usr/bin/hdiutil', ['convert', '-format', 'UDZO', '-tasks', '1', '-o', output, raw]);
} finally {
  if (!mounted) await rm(work, { recursive: true });
}
