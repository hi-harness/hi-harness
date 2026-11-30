import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, realpath } from 'node:fs/promises';
import { createServer as createLock } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { desktopConfigRoot, distributionRoot } from '../../../scripts/dev/distribution.mjs';

import { waitForReady } from './windows-ready.mjs';

if (process.platform !== 'win32' || process.arch !== 'x64')
  throw new Error('Windows 11 x64 is required.');

const desktop = fileURLToPath(new URL('../', import.meta.url));
const root = resolve(desktop, '../..');
const project = join(desktop, 'native-windows/HH.Desktop.Windows');
const executable = join(
  project,
  'bin/Debug/net10.0-windows10.0.19041.0/win-x64/HH.Desktop.Windows.exe',
);

function start(command, args, piped = false) {
  const child = spawn(command, args, {
    cwd: root,
    stdio: [piped ? 'pipe' : 'ignore', 'inherit', 'inherit'],
  });
  const done = once(child, 'close').then(([code]) => code ?? 1);
  // 退出可能早于首次读取就绪文件；由调用方统一处理。
  void done.catch(() => {});
  return { child, done };
}
async function run(command, args) {
  const code = await start(command, args).done;
  if (code !== 0) throw new Error('Command failed (' + code + '): ' + command);
}

const entry = join(distributionRoot, 'dist/desktop.js');
const external = process.env.HH_DESKTOP_CONNECTION_FILE;
const scope = await realpath(external || root);
const profile = createHash('sha256').update(scope).digest('hex');
const lock = createLock((socket) => socket.destroy());
let runtime, server, window;
let stopping = false;
function stop() {
  stopping = true;
  window?.child.stdin?.end();
  runtime?.child.stdin?.end();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
try {
  lock.listen('\\\\.\\pipe\\hh-windows-dev-' + profile);
  await once(lock, 'listening');
  const edition = join(distributionRoot, 'windows/WindowsEdition.cs');
  await run('dotnet', [
    'build',
    project,
    '-c',
    'Debug',
    ...(existsSync(edition) ? ['-p:HHWindowsEditionFile=' + edition] : []),
  ]);
  if (external) {
    process.env.HH_DESKTOP_CONNECTION_FILE = scope;
  } else {
    const prepared = await promisify(execFile)(executable, ['--prepare-workspace', profile], {
      encoding: 'utf8',
    });
    const data = prepared.stdout.trimEnd();
    const resources = join(data, 'resources');
    await mkdir(resources, { recursive: true });
    await run(process.execPath, [
      entry,
      'bundle',
      join(desktopConfigRoot, 'desktop-bundle.json'),
      resources,
    ]);
    await run(process.execPath, [
      join(root, 'apps/runtime-service/scripts/build-plugins.mjs'),
      join(resources, 'harness-plugins'),
      '--entries-only',
    ]);
    const retryUntil = Date.now() + 12_000;
    while (!stopping) {
      const nonce = randomUUID();
      runtime = start(
        executable,
        [
          '--dev-worker',
          process.execPath,
          join(desktop, 'dev/windows-worker-gate.mjs'),
          entry,
          data,
          resources,
          nonce,
        ],
        true,
      );
      const code = await Promise.race([runtime.done, waitForReady(data, nonce, runtime.child)]);
      if (typeof code === 'object') break;
      if (code !== 75 || Date.now() >= retryUntil) throw new Error('runtime_exited_' + code);
      await delay(100);
    }
    process.env.HH_DESKTOP_CONNECTION_FILE = join(data, 'data/desktop-connection.json');
  }
  if (!stopping) {
    delete process.env.HH_DESKTOP_NATIVE_DEV;
    server = await createServer({ root: desktop });
    await server.listen();
    if (!stopping) {
      window = start(
        executable,
        [
          '--dev-server',
          profile,
          join(desktop, 'public', 'hh-default-pet'),
          ...(external ? [] : [process.execPath, entry]),
        ],
        true,
      );
      const closed = window.done;
      process.exitCode = await (runtime
        ? Promise.race([closed, runtime.done.then((code) => code || 1)])
        : closed);
    }
  }
} finally {
  stop();
  try {
    await server?.close();
    await Promise.all([window?.done, runtime?.done]);
  } finally {
    lock.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
