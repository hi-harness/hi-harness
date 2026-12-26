import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  desktopConfigRoot,
  distribution,
  distributionRoot,
} from '../../scripts/dev/distribution.mjs';

const execute = promisify(execFile);
const mac = { skip: process.platform !== 'darwin', timeout: 90_000 };

async function installation(t, candidate) {
  const directory = await mkdtemp(join(tmpdir(), 'hh-packaged-runtime-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const env = {
    HOME: directory,
    CFFIXED_USER_HOME: directory,
    CODEX_HOME: join(directory, 'codex'),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    TMPDIR: directory,
  };
  const resources = candidate
    ? resolve(candidate, 'Contents/Resources')
    : join(directory, 'Resources');
  const executable = candidate ? join(resources, 'bin/node') : process.execPath;
  const entry = candidate
    ? join(resources, 'app/dist/desktop.js')
    : join(distributionRoot, 'dist/desktop.js');
  const options = { env, cwd: directory };
  if (!candidate) {
    await mkdir(resources);
    await execute(
      executable,
      [entry, 'bundle', join(desktopConfigRoot, 'desktop-bundle.json'), resources],
      options,
    );
  }
  return { directory, resources, executable, entry, options };
}

async function launchAndClose(t, installed, mode, closeLogPipe = false, architecture) {
  const { directory, resources, executable, entry, options } = installed;
  const nonce = randomUUID();
  const args = [entry, mode, directory, resources, nonce];
  const child = spawn(
    architecture ? '/usr/bin/arch' : executable,
    architecture ? ['-' + architecture, executable, ...args] : args,
    {
      ...options,
      stdio: ['pipe', 'ignore', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.on('data', (data) => {
    stderr = (stderr + data).slice(-4000);
  });
  const closed = once(child, 'close');
  try {
    const file = join(directory, 'desktop-ready.json');
    let ready;
    await t.waitFor(
      async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try {
          ready = JSON.parse(await readFile(file, 'utf8'));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        assert.equal(ready?.nonce, nonce);
      },
      { timeout: 40_000, interval: 80 },
    );
    assert.equal(child.exitCode, null, stderr);
    assert.equal(child.signalCode, null, stderr);
    const response = await fetch(ready.config.url + '/v1/agents', {
      headers: { authorization: 'Bearer ' + ready.config.token },
    });
    assert.equal(response.status, 200);
    assert.ok((await response.json()).items.length >= 1);
    if (mode === 'serve') {
      const embedding = await fetch(ready.config.url + '/v1/memory-store/embedding/settings', {
        headers: { authorization: 'Bearer ' + ready.config.token },
      });
      assert.equal(embedding.status, 200);
      assert.equal((await embedding.json()).selected, 'disabled');
    }
    if (closeLogPipe) child.stderr.destroy();
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

test(
  'a packaged Mac supervisor exits after its launcher dies even with stdin held open',
  mac,
  async (t) => {
    const { directory, resources, executable, entry, options } = await installation(
      t,
      process.env.HH_TEST_DESKTOP_APP,
    );
    // Hold a writer independently of both processes. EOF alone cannot pass this test.
    const fifo = join(directory, 'lifetime');
    await execute('/usr/bin/mkfifo', [fifo]);
    const writer = await open(fifo, 'r+');
    const reader = await open(fifo, 'r');
    const launch = `
    const [entry,directory,resources,nonce] = process.argv.slice(1);
    const host = require('node:child_process').spawn(process.execPath,
      [entry,'serve-setup',directory,resources,'mac-'+process.pid+'-'+nonce],
      {stdio:[3,'ignore','ignore']});
    host.unref();
    process.stdin.resume();
  `;
    const launcher = spawn(executable, ['-e', launch, entry, directory, resources, randomUUID()], {
      ...options,
      stdio: ['pipe', 'ignore', 'inherit', reader.fd],
    });
    const closed = once(launcher, 'close');
    try {
      let ready;
      await t.waitFor(
        async () => {
          ready = JSON.parse(await readFile(join(directory, 'desktop-ready.json'), 'utf8'));
          assert.ok(ready.nonce.startsWith('mac-' + launcher.pid + '-'));
        },
        { timeout: 40_000, interval: 100 },
      );
      launcher.stdin.end();
      await closed;
      await t.waitFor(
        () => {
          for (const pid of [ready.workerPid, ready.hostPid])
            assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        },
        { timeout: 20_000, interval: 100 },
      );
    } finally {
      launcher.stdin.end();
      await writer.close();
      await reader.close();
      await closed;
    }
  },
);

// Release jobs may supply the .app extracted from their DMG to run its packaged Node and entry.
test(
  'the packaged setup Runtime serves its temporary user and exits when the desktop closes',
  mac,
  async (t) => {
    await launchAndClose(t, await installation(t, process.env.HH_TEST_DESKTOP_APP), 'serve-setup');
  },
);

test(
  'the compact macOS runtime shuts down when the native launcher closes its log pipe',
  {
    ...mac,
    skip:
      mac.skip ||
      !process.env.HH_TEST_DESKTOP_APP ||
      distribution.package !== '@hi-harness/distribution-public',
  },
  async (t) => {
    const installed = await installation(t, process.env.HH_TEST_DESKTOP_APP);
    const files = await readdir(installed.resources, { recursive: true });
    assert.ok(!files.some((file) => file.split('/').includes('node_modules')));
    await launchAndClose(t, installed, 'serve-setup', true);
  },
);

test(
  'the universal macOS package starts the Runtime on each requested CPU architecture',
  {
    ...mac,
    skip: mac.skip || !process.env.HH_TEST_DESKTOP_APP || process.env.HH_MACOS_ARCH !== 'universal',
  },
  async (t) => {
    const app = resolve(process.env.HH_TEST_DESKTOP_APP);
    const installed = await installation(t, app);
    const info = JSON.parse(await readFile(join(installed.resources, 'build-info.json'), 'utf8'));
    assert.equal(info.architecture, 'universal');
    for (const binary of [join(app, 'Contents/MacOS/HHCollector'), installed.executable])
      assert.deepEqual(
        (await execute('/usr/bin/lipo', ['-archs', binary])).stdout.trim().split(/\s+/).sort(),
        ['arm64', 'x86_64'],
      );
    for (const architecture of process.arch === 'arm64' ? ['arm64', 'x86_64'] : ['x86_64']) {
      const { stdout } = await execute('/usr/bin/arch', [
        '-' + architecture,
        installed.executable,
        '-p',
        'process.arch',
      ]);
      assert.equal(stdout.trim(), architecture === 'arm64' ? 'arm64' : 'x64');
      await launchAndClose(t, installed, 'serve-setup', false, architecture);
    }
  },
);

async function configureRuntime(installed, dataRoot) {
  const { entry, executable, resources, directory, options } = installed;
  const { stdout } = await execute(executable, [entry, 'prepare', directory, resources], options);
  const settings = JSON.parse(stdout);
  settings.decision = {
    enabled: true,
    provider: 'jev-chat-completions',
    endpoint: 'http://127.0.0.1:9/v1/chat/completions',
    model: 'jev',
    tokenEnv: 'HH_DECISION_TOKEN',
  };
  const configure = execute(executable, [entry, 'configure', directory, resources], options);
  configure.child.stdin.end(
    JSON.stringify({ settings, token: 'synthetic-offline-model-token', completeFirstRun: true }),
  );
  await configure;
  const configFile = join(directory, 'hh.json');
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  if (dataRoot) config.storage.dataRoot = dataRoot;
  config.memory = { enabled: false };
  await writeFile(configFile, JSON.stringify(config));
}

test(
  'the configured Runtime exits cleanly on desktop close after cold start and relaunch',
  mac,
  async (t) => {
    const installed = await installation(t, process.env.HH_TEST_DESKTOP_APP);
    await configureRuntime(installed);
    await launchAndClose(t, installed, 'serve');
    await launchAndClose(t, installed, 'serve');
  },
);

async function waitForService(t, expected, child) {
  await t.waitFor(
    async () => {
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
      const ready = JSON.parse(await readFile(join(expected, 'desktop-ready.json'), 'utf8'));
      assert.ok(ready.nonce.startsWith('mac-' + child.pid + '-'));
      const response = await fetch(ready.config.url + '/v1/agents', {
        headers: { authorization: 'Bearer ' + ready.config.token },
      });
      assert.equal(response.status, 200);
    },
    { timeout: 45_000, interval: 120 },
  );
}

test(
  'a public app launched without arguments uses its own Application Support directory',
  {
    skip:
      process.platform !== 'darwin' ||
      !process.env.HH_TEST_DESKTOP_APP ||
      distribution.package !== '@hi-harness/distribution-public',
    timeout: 180_000,
  },
  async (t) => {
    const candidate = process.env.HH_TEST_DESKTOP_APP;
    const { directory: home, options, resources } = await installation(t, candidate);
    const release = JSON.parse(await readFile(join(resources, 'release-config.json'), 'utf8'));
    if (release.manualUpdates) {
      const { stdout } = await execute(
        resolve(candidate, 'Contents/MacOS/HHCollector'),
        ['--check-for-updates'],
        { ...options, timeout: 15000 },
      );
      assert.deepEqual(JSON.parse(stdout), {
        state: 'manual_install',
        currentVersion: release.version,
      });
    }
    const support = join(home, 'Library', 'Application Support');
    const employee = join(support, release.testVersion ? 'HH SIT' : 'HH');
    const expected = join(support, release.testVersion ? 'hiharness-sit' : 'hiharness');
    await mkdir(employee, { recursive: true });
    await writeFile(join(employee, 'desktop-settings.json'), 'employee settings sentinel');
    // Exercise an installed app even when the supplied artifact is still mounted read-only.
    const installedApp = join(home, 'hi harness.app');
    await execute('/usr/bin/ditto', [resolve(candidate), installedApp]);
    const binary = resolve(installedApp, 'Contents/MacOS/HHCollector');
    const child = spawn(binary, [], { ...options, stdio: 'ignore' });
    const closed = once(child, 'close');
    try {
      await waitForService(t, expected, child);
      await t.test(
        'closing the last alert to retry keeps the second desktop alive',
        async (subtest) => {
          const driver = join(home, 'startup-alert');
          await execute(
            'xcrun',
            ['swiftc', 'tests/runtime/mac-startup-alert.swift', '-o', driver],
            { signal: subtest.signal },
          );
          const second = spawn(binary, ['-hh.desktop.language', 'en'], {
            ...options,
            stdio: 'ignore',
          });
          const secondClosed = once(second, 'close');
          const alert = (mode) =>
            execute(driver, [String(second.pid), installedApp, mode], { signal: subtest.signal });
          try {
            try {
              await alert('inspect');
            } catch (error) {
              if (error.code === 77)
                return subtest.skip('macOS Accessibility permission unavailable');
              throw error;
            }
            await waitForService(t, expected, child);
            child.kill();
            await closed;
            await alert('retry');
            await waitForService(t, expected, second);
          } finally {
            if (second.exitCode === null && second.signalCode === null) second.kill();
            await secondClosed;
          }
        },
      );
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
    assert.deepEqual(await readdir(employee), ['desktop-settings.json']);
    assert.equal(
      await readFile(join(employee, 'desktop-settings.json'), 'utf8'),
      'employee settings sentinel',
    );
  },
);

test(
  'switching from a busy custom profile reopens the original closed window without replacing its worker',
  {
    skip:
      mac.skip ||
      !process.env.HH_TEST_DESKTOP_APP ||
      distribution.package !== '@hi-harness/distribution-public',
    timeout: 160000,
  },
  async (t) => {
    const candidate = process.env.HH_TEST_DESKTOP_APP;
    const install = await installation(t, candidate);
    const { directory, options } = install;
    const app = join(directory, 'hi harness.app');
    const profile = join(directory, 'profile');
    const driver = join(directory, 'alert');
    await mkdir(profile);
    await execute('/usr/bin/ditto', [resolve(candidate), app]);
    await execute('xcrun', ['swiftc', 'tests/runtime/mac-startup-alert.swift', '-o', driver], {
      signal: t.signal,
    });
    const resources = join(app, 'Contents/Resources');
    await configureRuntime(
      {
        ...install,
        directory: profile,
        resources,
        entry: join(resources, 'app/dist/desktop.js'),
        executable: join(resources, 'bin/node'),
      },
      'custom data',
    );
    const children = [];
    function launch() {
      const child = spawn(
        resolve(app, 'Contents/MacOS/HHCollector'),
        ['--data-directory', profile, '-hh.desktop.language', 'en'],
        { ...options, stdio: 'ignore' },
      );
      children.push({ child, closed: once(child, 'close') });
      return child;
    }
    const drive = (child, action) =>
      execute(driver, [String(child.pid), app, action], { signal: t.signal });
    const current = async () =>
      JSON.parse(await readFile(join(profile, 'desktop-ready.json'), 'utf8'));
    try {
      const first = launch();
      await waitForService(t, profile, first);
      const { workerPid } = await current();
      try {
        await drive(first, 'close');
      } catch (error) {
        if (error.code === 77) return t.skip('macOS Accessibility permission unavailable');
        throw error;
      }
      await drive(first, 'closed');
      await waitForService(t, profile, first);
      const second = launch();
      await drive(second, 'switch');
      await t.waitFor(() => assert.equal(second.exitCode, 0), { timeout: 8000 });
      await drive(first, 'front');
      await waitForService(t, profile, first);
      assert.equal((await current()).workerPid, workerPid);
    } finally {
      for (const { child, closed } of children.reverse()) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await closed;
      }
    }
  },
);
