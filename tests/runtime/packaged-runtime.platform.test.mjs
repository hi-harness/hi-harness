import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { storageDesktopRestartExitCode } from '../../apps/runtime-service/dist/launch/control.js';

import {
  desktopConfigRoot,
  distribution,
  distributionRoot,
} from '../../scripts/dev/distribution.mjs';

const execute = promisify(execFile);
const mac = { skip: process.platform !== 'darwin', timeout: 90_000 };
const migrationStartupWait = 610_000;

async function installation(t, candidate, startupWait = 40_000) {
  const directory = await mkdtemp(join(tmpdir(), 'hh-packaged-runtime-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const scratch = join(directory, 'tmp');
  await mkdir(scratch);
  const env = {
    HOME: directory,
    CFFIXED_USER_HOME: directory,
    CODEX_HOME: join(directory, 'codex'),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    TMPDIR: scratch,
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
  return { directory, resources, executable, entry, options, scratch, startupWait };
}

async function configureInstallation({ entry, executable, resources, directory, options }) {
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
  const dataRoot = join(directory, 'data');
  assert.equal(resolve(directory, config.storage.dataRoot), dataRoot);
  config.memory = { enabled: false };
  await writeFile(configFile, JSON.stringify(config));
  return dataRoot;
}

async function withPackagedHost(
  t,
  installed,
  mode,
  scenario,
  { closeLogPipe = false, architecture } = {},
) {
  const { directory, resources, executable, entry, options, startupWait } = installed;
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
  const { events, recentEventNames } = storageEvents(child.stderr);
  const closed = once(child, 'close');
  let expectedExit = 0;
  try {
    const file = join(directory, 'desktop-ready.json');
    async function waitForWorker(previousPid, sample, timeout = startupWait) {
      let ready;
      await t.waitFor(
        async () => {
          const diagnostics = recentEventNames.join(', ');
          assert.equal(child.exitCode, null, diagnostics);
          assert.equal(child.signalCode, null, diagnostics);
          await sample?.();
          ready = JSON.parse(await readFile(file, 'utf8'));
          assert.equal(ready.nonce, nonce);
          assert.equal(ready.hostPid, child.pid);
          assert.ok(ready.workerPid && ready.workerPid !== previousPid);
        },
        { timeout, interval: sample ? 100 : 50 },
      );
      return ready;
    }
    await scenario(
      await waitForWorker(),
      async (previous, operationId, sample) => {
        child.stdin.write(
          JSON.stringify({
            kind: 'apply_storage_primary',
            ...(operationId ? { storageStartupOperationId: operationId } : {}),
          }) + '\n',
        );
        return waitForWorker(
          previous.workerPid,
          sample,
          operationId ? migrationStartupWait : undefined,
        );
      },
      events,
      async () => {
        expectedExit = storageDesktopRestartExitCode;
        child.stdin.write(
          JSON.stringify({ kind: 'apply_storage_primary', relaunchDesktop: true }) + '\n',
        );
        assert.deepEqual(await closed, [expectedExit, null], recentEventNames.join(', '));
      },
    );
    if (closeLogPipe) child.stderr.destroy();
    if (expectedExit === 0) child.stdin.end();
    assert.deepEqual(await closed, [expectedExit, null], recentEventNames.join(', '));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

function storageEvents(stderr) {
  const events = [];
  const recentEventNames = [];
  let partial = '';
  stderr.setEncoding('utf8');
  stderr.on('data', (chunk) => {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop().slice(-16384);
    for (const line of lines) {
      const fields = /\]\[({.*})\]$/.exec(line);
      if (!fields) continue;
      try {
        const event = JSON.parse(fields[1]);
        if (typeof event.event !== 'string') continue;
        recentEventNames.push(event.event);
        if (recentEventNames.length > 30) recentEventNames.shift();
        if (event.event.startsWith('storage.creation_')) events.push(event);
      } catch {
        // A non-structured stderr line is not product evidence.
      }
    }
  });
  return { events, recentEventNames };
}

async function launchAndClose(t, installed, mode, closeLogPipe = false, architecture) {
  await withPackagedHost(
    t,
    installed,
    mode,
    async (ready) => {
      const response = await fetch(ready.config.url + '/v1/agents', {
        headers: { authorization: 'Bearer ' + ready.config.token },
      });
      assert.equal(response.status, 200);
      assert.ok((await response.json()).items.length >= 1);
      const requestStorage = (token) =>
        fetch(ready.config.url + '/_hh/runtime/storage-instances', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'list' }),
        });
      const withoutHostGrant = await requestStorage(ready.config.token);
      assert.equal(withoutHostGrant.status, 404);
      await withoutHostGrant.body?.cancel();
      if (mode === 'serve') {
        assert.match(ready.storageControlToken, /^[a-f0-9]{64}$/);
        assert.equal(ready.config.storageControlToken, undefined);
        const storage = await requestStorage(ready.storageControlToken);
        assert.equal(storage.status, 200);
        const { snapshot } = await storage.json();
        assert.ok(snapshot.instances.some(({ id }) => id === snapshot.primaryStorageId));
        const embedding = await fetch(ready.config.url + '/v1/memory-store/embedding/settings', {
          headers: { authorization: 'Bearer ' + ready.config.token },
        });
        assert.equal(embedding.status, 200);
        assert.equal((await embedding.json()).selected, 'disabled');
      } else {
        assert.equal(ready.storageControlToken, undefined);
      }
    },
    { closeLogPipe, architecture },
  );
}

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
      mac.skip || !process.env.HH_TEST_DESKTOP_APP || process.env.HH_COMPACT_MACOS_RELEASE !== '1',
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

test(
  'the configured Runtime exits cleanly on desktop close after cold start and relaunch',
  mac,
  async (t) => {
    const installed = await installation(t, process.env.HH_TEST_DESKTOP_APP);
    await configureInstallation(installed);
    await launchAndClose(t, installed, 'serve');
    await launchAndClose(t, installed, 'serve');
  },
);

const sqliteFormat = { type: 'standard', format: 'sqlite', formatVersion: 1 };
const fixtureScope = ['fixture', 'fixture', 'fixture'];
const fixtureCollection = 'installed-storage-fixture';
const fixtureRows = 8192;
const fixtureValue = JSON.stringify({ payload: 'x'.repeat(4096) });

function seedSnapshotFixture(path) {
  // Bulk seed the closed synthetic database. All lifecycle mutations use the Runtime API.
  return usingDatabase(path, false, (database) => {
    database.exec('BEGIN');
    const insert = database.prepare(
      'INSERT INTO records (tenant, account, agent, collection, id, revision, value) VALUES (?, ?, ?, ?, ?, 1, ?)',
    );
    for (let i = 0; i < fixtureRows; i++) {
      insert.run(...fixtureScope, fixtureCollection, String(i), fixtureValue);
    }
    database.exec('COMMIT');
    return database.prepare('PRAGMA user_version').get().user_version;
  });
}

function usingDatabase(path, readOnly, inspect) {
  const database = new DatabaseSync(path, { readOnly });
  try {
    return inspect(database);
  } finally {
    database.close();
  }
}

function assertStoredTasks(path, goalId, expectedTasks, schemaVersion) {
  // Inspect closed databases without creating WAL sidecars in the cleanup target.
  usingDatabase(pathToFileURL(path).href + '?mode=ro&immutable=1', true, (database) => {
    assert.equal(database.prepare('PRAGMA user_version').get().user_version, schemaVersion);
    const fixture = database.prepare(
      'SELECT count(*) AS rows FROM records WHERE tenant = ? AND account = ? AND agent = ? AND collection = ? AND value = ?',
    );
    assert.equal(fixture.get(...fixtureScope, fixtureCollection, fixtureValue).rows, fixtureRows);
    const tasks = database.prepare(
      'SELECT task_id AS taskId, title, revision FROM tasks WHERE goal_id = ?',
    );
    assert.deepEqual(
      tasks
        .all(goalId)
        .map((row) => ({ ...row }))
        .sort(byTaskId),
      [...expectedTasks].sort(byTaskId),
    );
  });
}

function byTaskId(a, b) {
  return a.taskId.localeCompare(b.taskId);
}

async function diskBytes(path) {
  try {
    const file = await stat(path);
    if (!file.isDirectory()) return file.blocks * 512;
    let bytes = 0;
    for (const name of await readdir(path)) bytes += await diskBytes(join(path, name));
    return bytes;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}

async function diskIdentity(path) {
  const { dev, ino } = await stat(path, { bigint: true });
  return { dev, ino };
}

async function requestJson(ready, path, body, token = ready.config.token) {
  const response = await fetch(ready.config.url + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const output = await response.json();
  assert.equal(response.status, 200, path);
  return output;
}

const realStorageSource = process.env.HH_TEST_REAL_STORAGE_SOURCE;

async function copyClosedFixture(input, destination) {
  const path = resolve(input);
  const original = await stat(path, { bigint: true });
  assert.ok(original.isFile() && original.size > 5_000_000_000n);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    await assert.rejects(stat(path + suffix), { code: 'ENOENT' });
  }
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await copyFile(path, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  assert.notDeepEqual(await diskIdentity(path), await diskIdentity(destination));
  return async () => {
    const current = await stat(path, { bigint: true });
    for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
      assert.equal(current[key], original[key]);
    }
  };
}

function assertCreationEvents(
  events,
  operationId,
  verifyData,
  { minimumRows = fixtureRows, verificationDuringCopy = false } = {},
) {
  const observed = events.filter((event) => event.operationId === operationId);
  const copied = observed.find(({ event }) => event === 'storage.creation_copied');
  const checked = observed.find(({ event }) => event === 'storage.creation_checked');
  const verified = observed.find(({ event }) => event === 'storage.creation_verified');
  assert.equal(copied?.status, 'ok');
  assert.equal(checked?.status, 'ok');
  assert.equal(verified?.status, verifyData ? 'ok' : 'skipped');
  assert.ok(Number.isSafeInteger(checked.schemaVersion) && checked.schemaVersion > 0);
  assert.ok(Number.isSafeInteger(checked.mainBytes) && checked.mainBytes > 0);
  assert.ok(Number.isSafeInteger(checked.walBytes) && checked.walBytes >= 0);
  assert.ok(Number.isSafeInteger(checked.rowCount) && checked.rowCount >= minimumRows);
  for (const entry of [copied, checked]) {
    assert.ok(Number.isFinite(entry.elapsedMs) && entry.elapsedMs >= 0);
  }
  if (verifyData && (!verificationDuringCopy || verified.elapsedMs !== undefined))
    assert.ok(Number.isFinite(verified.elapsedMs) && verified.elapsedMs >= 0);
  return { copied, checked, verified };
}

test(
  'the packaged host copies SQLite on startup, switches primary and preserves synchronous writes',
  { ...mac, timeout: realStorageSource ? 7 * migrationStartupWait + 120_000 : 210_000 },
  async (t) => {
    const installed = await installation(
      t,
      process.env.HH_TEST_DESKTOP_APP,
      realStorageSource ? migrationStartupWait : undefined,
    );
    const dataRoot = await configureInstallation(installed);
    const databaseRoot = join(dataRoot, 'db');
    const firstPath = join(databaseRoot, 'pa.sqlite');
    if (realStorageSource) t.after(await copyClosedFixture(realStorageSource, firstPath));
    const instancePath = (id) => join(databaseRoot, 'instances', id, 'pa.sqlite');
    const readLayout = async () => JSON.parse(await readFile(join(dataRoot, 'db.json'), 'utf8'));

    let ready;
    const storage = (command) =>
      requestJson(ready, '/_hh/runtime/storage-instances', command, ready.storageControlToken);
    const list = async () => (await storage({ action: 'list' })).snapshot;
    const issue = async (command, operationId = randomUUID()) =>
      storage({ ...command, operationId, expectedRevision: (await list()).configRevision });
    const assertLayout = async (primary, ids) => {
      const snapshot = await list();
      const layout = await readLayout();
      assert.equal(snapshot.primaryStorageId, primary);
      assert.equal(layout.primaryStorageId, primary);
      assert.deepEqual([...layout.synchronousStorageIds].sort(), [...ids].sort());
      assert.deepEqual(layout.activeStorages.map(({ id }) => id).sort(), [...ids].sort());
      for (const id of ids)
        assert.equal(snapshot.instances.find((entry) => entry.id === id)?.state, 'ready');
      return snapshot;
    };

    let first;
    let goalId;
    let taskPath;
    let edited;
    let removed;
    const task = (body) => requestJson(ready, taskPath, body);
    const createTask = async (title) => {
      const { taskId, revision } = await task({
        action: 'create',
        title,
        description: 'Synthetic installed storage fixture',
        worker: 'human',
        checkAt: null,
        dueAt: null,
      });
      assert.ok(taskId);
      return { taskId, revision, title };
    };
    const assertRoutedTasks = async (expectedTasks) => {
      const { items } = await task();
      assert.deepEqual(
        items.map(({ taskId, title, revision }) => ({ taskId, title, revision })).sort(byTaskId),
        [...expectedTasks].sort(byTaskId),
      );
    };

    await withPackagedHost(t, installed, 'serve', async (worker) => {
      ready = worker;
      ({ primaryStorageId: first } = await list());
      assert.equal((await readLayout()).primaryStorageId, first);
      ({ goalId } = await requestJson(ready, '/v1/goals', {
        title: 'Storage migration fixture',
        description: 'Verify data through the packaged Runtime.',
      }));
      taskPath = '/v1/goals/' + goalId + '/tasks';
      edited = await createTask('Task kept across both switches');
      removed = await createTask('Task deleted on the second primary');
    });
    const schemaVersion = seedSnapshotFixture(firstPath);
    const firstIdentity = await diskIdentity(firstPath);
    t.diagnostic(
      `SQLite fixture: schema ${schemaVersion}, ${(await stat(firstPath)).size} source bytes`,
    );

    let second;
    let third;
    let expectedTasks = [edited, removed];
    await withPackagedHost(t, installed, 'serve', async (worker, restart, events) => {
      ready = worker;
      assert.equal((await list()).primaryStorageId, first);
      await assertRoutedTasks(expectedTasks);
      const storageDiskBytes = async () =>
        (await diskBytes(databaseRoot)) + (await diskBytes(installed.scratch));

      async function createInstance(primary, ids, sourcePath, settings = {}) {
        const operationId = randomUUID();
        const initialDiskBytes = await storageDiskBytes();
        let peakDiskBytes = initialDiskBytes;
        let stagedSnapshot = false;
        const sample = async () => {
          peakDiskBytes = Math.max(peakDiskBytes, await storageDiskBytes());
          const scratchEntries = await readdir(installed.scratch);
          stagedSnapshot ||= scratchEntries.some((name) =>
            /^hh-storage-(baseline|restore)-/.test(name),
          );
        };
        const result = await issue(
          { action: 'create', format: sqliteFormat, config: {}, ...settings },
          operationId,
        );
        const pending = result.snapshot.instances.find(
          (entry) => entry.creation?.operationId === operationId,
        );
        assert.ok(pending);
        assert.equal(pending.state, 'pending');
        assert.equal(result.snapshot.primaryStorageId, primary);
        assert.equal(result.restartRequired, true);
        assert.equal(result.storageStartupOperationId, operationId);
        const id = pending.id;
        const destination = instancePath(id);
        await assert.rejects(stat(destination), { code: 'ENOENT' });
        const start = performance.now();
        ready = await restart(ready, operationId, sample);
        await sample();
        assert.equal(stagedSnapshot, false);
        const snapshot = await assertLayout(primary, [...ids, id]);
        const published = snapshot.instances.find((entry) => entry.id === id);
        assert.equal(published.creation, undefined);
        assert.ok(!published.actions.includes('migrate'));
        assert.notDeepEqual(await diskIdentity(destination), await diskIdentity(sourcePath));
        await t.waitFor(() =>
          assert.ok(
            events.some(
              (event) =>
                event.operationId === operationId && event.event === 'storage.creation_verified',
            ),
          ),
        );
        const { copied, checked, verified } = assertCreationEvents(
          events,
          operationId,
          settings.verifyData === true,
        );
        t.diagnostic(
          `SQLite ${settings.copyMethod ?? 'logical'} copy: ${copied.elapsedMs} ms, ` +
            `check ${checked.elapsedMs} ms (${checked.mainBytes} database bytes, ${checked.walBytes} WAL bytes, ${checked.rowCount} rows), ` +
            `verification ${verified.elapsedMs === undefined ? 'skipped' : verified.elapsedMs + ' ms'}, ` +
            `restart ${Math.round(performance.now() - start)} ms, ${peakDiskBytes - initialDiskBytes} extra allocated bytes at sampled peak`,
        );
        await assertRoutedTasks(expectedTasks);
        return id;
      }

      async function switchPrimary(from, to, ids, path, identity, online) {
        const original = ready;
        const result = await issue({
          action: 'requestPrimary',
          targetId: to,
          ...(online && { online }),
        });
        const start = performance.now();
        if (online) {
          assert.equal(result.restartRequired, undefined);
          assert.equal(result.snapshot.primaryStorageId, to);
          const session = await readFile(join(installed.directory, 'desktop-ready.json'), 'utf8');
          assert.equal(JSON.parse(session).workerPid, original.workerPid);
        } else {
          assert.equal(result.restartRequired, true);
          assert.equal(result.snapshot.primaryStorageId, from);
          assert.equal(result.snapshot.publication.state, 'pending');
          ready = await restart(original);
          assert.notEqual(ready.workerPid, original.workerPid);
          assert.notEqual(ready.storageControlToken, original.storageControlToken);
        }
        const snapshot = await assertLayout(to, ids);
        assert.equal(snapshot.publication.targetId, to);
        assert.equal(snapshot.publication.state, 'committed');
        assert.deepEqual(await diskIdentity(path), identity);
        await assertRoutedTasks(expectedTasks);
        t.diagnostic(
          `SQLite ${online ? 'online' : 'restart'} primary switch verified in ${Math.round(performance.now() - start)} ms`,
        );
      }

      async function retireAndClean(id, primary, ids, path, identity) {
        const { snapshot: retired } = await issue({ action: 'retire', targetId: id });
        const instance = retired.instances.find((entry) => entry.id === id);
        assert.equal(retired.primaryStorageId, primary);
        assert.equal(instance?.state, 'retired');
        assert.ok(instance.actions.includes('cleanup'));
        assert.deepEqual(await diskIdentity(path), identity);
        assertStoredTasks(path, goalId, expectedTasks, schemaVersion);
        await issue({ action: 'cleanup', targetId: id });
        const snapshot = await assertLayout(primary, ids);
        assert.ok(
          !snapshot.instances.find((entry) => entry.id === id)?.actions.includes('cleanup'),
        );
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          await assert.rejects(stat(path + suffix), { code: 'ENOENT' });
        }
      }

      second = await createInstance(first, [first], firstPath);
      const secondPath = instancePath(second);
      const secondIdentity = await diskIdentity(secondPath);
      await switchPrimary(first, second, [first, second], secondPath, secondIdentity, true);
      const updated = await task({
        action: 'update',
        taskId: edited.taskId,
        expectedRevision: edited.revision,
        patch: { title: 'Existing task updated while the second instance was primary' },
      });
      assert.equal(updated.revision, edited.revision + 1);
      const deletion = await task({
        action: 'delete',
        taskId: removed.taskId,
        expectedRevision: removed.revision,
      });
      assert.equal(deletion.status, 'deleted');
      expectedTasks = [
        { taskId: updated.taskId, title: updated.title, revision: updated.revision },
        await createTask('Task created while the second instance was primary'),
      ];
      await switchPrimary(second, first, [first, second], firstPath, firstIdentity);
      expectedTasks.push(await createTask('Task created after restarting on the first instance'));
      await switchPrimary(first, second, [first, second], secondPath, secondIdentity, true);
      await retireAndClean(first, second, [second], firstPath, firstIdentity);

      assert.equal(
        (await list()).formats.find(({ format }) => format === 'sqlite')?.physicalCopyAvailable,
        true,
      );
      const physical = await createInstance(second, [second], secondPath, {
        copyMethod: 'physical',
        verifyData: Boolean(realStorageSource),
      });
      const physicalPath = instancePath(physical);
      const physicalIdentity = await diskIdentity(physicalPath);
      expectedTasks.push(await createTask('Task written while the physical copy was enabled'));
      await retireAndClean(physical, second, [second], physicalPath, physicalIdentity);

      third = await createInstance(second, [second], secondPath, { verifyData: true });
      expectedTasks.push(await createTask('Task written to both enabled instances'));
      if (realStorageSource) {
        const soakStarted = performance.now();
        for (const index of [1, 2, 3]) {
          await delay(11_000);
          expectedTasks.push(await createTask(`Sustained synchronous write ${index}`));
          await assertRoutedTasks(expectedTasks);
        }
        t.diagnostic(
          `SQLite synchronous write window: ${Math.round(performance.now() - soakStarted)} ms`,
        );
      }
      await assertRoutedTasks(expectedTasks);
    });

    await withPackagedHost(t, installed, 'serve', async (worker) => {
      ready = worker;
      await assertLayout(second, [second, third]);
      await assertRoutedTasks(expectedTasks);
      expectedTasks.push(
        await createTask('Task written to both enabled instances after a cold restart'),
      );
      await assertRoutedTasks(expectedTasks);
    });
    await assert.rejects(stat(firstPath), { code: 'ENOENT' });
    assertStoredTasks(instancePath(second), goalId, expectedTasks, schemaVersion);
    assertStoredTasks(instancePath(third), goalId, expectedTasks, schemaVersion);
  },
);

test(
  'a public app launched without arguments uses its own Application Support directory',
  {
    skip:
      process.platform !== 'darwin' ||
      !process.env.HH_TEST_DESKTOP_APP ||
      distribution.package !== '@hh/distribution-public',
    timeout: 90_000,
  },
  async (t) => {
    const candidate = process.env.HH_TEST_DESKTOP_APP;
    const { directory: home, options, resources } = await installation(t, candidate);
    const release = JSON.parse(await readFile(join(resources, 'release-config.json'), 'utf8'));
    const support = join(home, 'Library', 'Application Support');
    const employee = join(support, release.testVersion ? 'HH SIT' : 'HH');
    const expected = join(support, release.testVersion ? 'hiharness-sit' : 'hiharness');
    await mkdir(employee, { recursive: true });
    await writeFile(join(employee, 'desktop-settings.json'), 'employee settings sentinel');
    const child = spawn(resolve(candidate, 'Contents/MacOS/HHCollector'), [], {
      ...options,
      stdio: 'ignore',
    });
    const closed = once(child, 'close');
    try {
      await t.waitFor(
        async () => {
          if (child.exitCode !== null || child.signalCode !== null)
            throw new Error('desktop exited');
          const ready = JSON.parse(await readFile(join(expected, 'desktop-ready.json'), 'utf8'));
          const response = await fetch(ready.config.url + '/v1/agents', {
            headers: { authorization: 'Bearer ' + ready.config.token },
          });
          assert.equal(response.status, 200);
        },
        { timeout: 45_000, interval: 120 },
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

const splitSqliteFormat = { ...sqliteFormat, formatVersion: 2 };
const realSplitSource = process.env.HH_TEST_REAL_SPLIT_STORAGE_SOURCE;
const splitAgentFiles = new Map([
  ['pa.sqlite', 'pa_core_records'],
  ['events.sqlite', 'event_records'],
  ['conversations.sqlite', 'conversation_records'],
  ['stats.sqlite', 'usage_records'],
  ['memory.sqlite', 'memory_records'],
]);
const legacyWriteWindowMs = 24 * 60 * 60 * 1000;

async function assertSplitTasks(databaseRoot, id, goalId, expectedTasks) {
  const instance = join(databaseRoot, 'instances', id);
  const { directory } = JSON.parse(await readFile(join(instance, 'layout.json'), 'utf8'));
  assert.match(directory, /^layout-[a-f0-9-]{36}$/);
  const layout = join(instance, directory);
  const readClosed = (path, query) =>
    usingDatabase(pathToFileURL(path).href + '?mode=ro&immutable=1', true, query);
  const { schema, agentCount } = readClosed(join(layout, 'shared.sqlite'), (database) => {
    assert.ok(
      database
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='account_records'")
        .get(),
    );
    return {
      schema: database.prepare('PRAGMA user_version').get().user_version,
      agentCount: database.prepare('SELECT count(*) AS count FROM hh_storage_v2_agents').get()
        .count,
    };
  });
  assert.ok(schema > 0 && agentCount > 0);
  const agents = await readdir(layout, { withFileTypes: true });
  const agentDirectories = agents
    .filter((entry) => entry.isDirectory() && /^pa-[a-f0-9]{64}$/.test(entry.name))
    .map((entry) => entry.name);
  assert.equal(agentDirectories.length, agentCount);
  let foundGoal = 0;
  for (const agent of agentDirectories) {
    for (const [filename, recordTable] of splitAgentFiles) {
      readClosed(join(layout, agent, filename), (database) => {
        assert.equal(database.prepare('PRAGMA user_version').get().user_version, schema);
        assert.ok(
          database
            .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
            .get(recordTable),
        );
        if (
          filename !== 'pa.sqlite' ||
          !database.prepare('SELECT 1 FROM goals WHERE goal_id=? LIMIT 1').get(goalId)
        )
          return;
        foundGoal++;
        assert.deepEqual(
          database
            .prepare('SELECT task_id AS taskId, title, revision FROM tasks WHERE goal_id=?')
            .all(goalId)
            .map((row) => ({ ...row }))
            .sort(byTaskId),
          [...expectedTasks].sort(byTaskId),
        );
      });
    }
  }
  assert.equal(foundGoal, 1);
  return agentCount;
}

test(
  'the packaged host upgrades to split SQLite and switches between synchronous v2 instances',
  { ...mac, timeout: realSplitSource ? 4 * migrationStartupWait + 120_000 : 210_000 },
  async (t) => {
    const installed = await installation(
      t,
      process.env.HH_TEST_DESKTOP_APP,
      realSplitSource ? migrationStartupWait : undefined,
    );
    const dataRoot = await configureInstallation(installed);
    const databaseRoot = join(dataRoot, 'db');
    const sourcePath = join(databaseRoot, 'pa.sqlite');
    if (realSplitSource) t.after(await copyClosedFixture(realSplitSource, sourcePath));
    const readLayout = async () => JSON.parse(await readFile(join(dataRoot, 'db.json'), 'utf8'));
    const readyPath = join(installed.directory, 'desktop-ready.json');
    const startupPath = join(installed.directory, 'desktop-startup.json');
    const expectedTasks = [];
    let goalId;
    let taskPath;
    let ready;
    let legacy;
    const storage = (command) =>
      requestJson(ready, '/_hh/runtime/storage-instances', command, ready.storageControlToken);
    const list = async () => (await storage({ action: 'list' })).snapshot;
    const issue = async (command, operationId = randomUUID()) =>
      storage({ ...command, operationId, expectedRevision: (await list()).configRevision });
    const task = (body) => requestJson(ready, taskPath, body);
    const addTask = async (title) => {
      const { taskId, revision } = await task({
        action: 'create',
        title,
        description: 'Synthetic SQLite v2 acceptance fixture',
        worker: 'human',
        checkAt: null,
        dueAt: null,
      });
      assert.ok(taskId);
      expectedTasks.push({ taskId, revision, title });
    };
    const assertTasks = async () => {
      const { items } = await task();
      assert.deepEqual(
        items.map(({ taskId, title, revision }) => ({ taskId, title, revision })).sort(byTaskId),
        [...expectedTasks].sort(byTaskId),
      );
    };
    await withPackagedHost(t, installed, 'serve', async (worker) => {
      ready = worker;
      const snapshot = await list();
      legacy = snapshot.primaryStorageId;
      assert.equal(snapshot.instances.find(({ id }) => id === legacy)?.formatVersion, 1);
      ({ goalId } = await requestJson(ready, '/v1/goals', {
        title: 'SQLite v2 acceptance fixture',
        description: 'Observe migrated and synchronously written tasks through the Runtime.',
      }));
      assert.ok(goalId);
      taskPath = '/v1/goals/' + goalId + '/tasks';
      await addTask('Task kept across upgrade');
      await addTask('Task removed after upgrade');
    });
    const sourceIdentity = await diskIdentity(sourcePath);
    t.diagnostic('Split migration source bytes: ' + (await stat(sourcePath)).size);
    let first;
    let second;
    async function assertLayout(primary, ids) {
      const layout = await readLayout();
      const snapshot = await list();
      assert.equal(snapshot.primaryStorageId, primary);
      assert.equal(layout.primaryStorageId, primary);
      assert.deepEqual(layout.activeStorages.map(({ id }) => id).sort(), [legacy, ...ids].sort());
      const synchronous = layout.synchronousStorageIds ?? [primary];
      assert.deepEqual([...synchronous].sort(), [legacy, ...ids].sort());
      for (const id of ids) {
        const instance = snapshot.instances.find((entry) => entry.id === id);
        assert.equal(instance?.state, 'ready');
        assert.equal(instance.formatVersion, 2);
        assert.ok(!instance.actions.includes('migrate'));
      }
      const source = snapshot.instances.find(({ id }) => id === legacy);
      assert.equal(source?.state, 'ready');
      assert.equal(source.lifecycle?.state, 'scheduled');
      assert.equal(source.lifecycle.writing, true);
      assert.deepEqual(source.actions, []);
      return { snapshot, layout };
    }
    let beforeDesktopRestart;
    let desktopSwitchOperationId;
    await withPackagedHost(t, installed, 'serve', async (worker, restart, events, relaunch) => {
      ready = worker;
      async function initializeSplit({ replace }) {
        const before = await list();
        const available = before.formats.find(
          ({ format, formatVersion }) => format === 'sqlite' && formatVersion === 2,
        );
        assert.ok(available);
        assert.equal(available.physicalCopyAvailable, undefined);
        assert.equal(available.makePrimaryRequired === true, replace);
        const operationId = randomUUID();
        const result = await issue(
          {
            action: 'create',
            format: splitSqliteFormat,
            config: {},
            ...(replace ? { makePrimary: true } : { verifyData: true }),
          },
          operationId,
        );
        assert.equal(result.snapshot.primaryStorageId, before.primaryStorageId);
        assert.equal(result.restartRequired, true);
        assert.equal(result.storageStartupOperationId, operationId);
        const pending = result.snapshot.instances.find(
          ({ creation }) => creation?.operationId === operationId,
        );
        assert.equal(pending?.state, 'pending');
        const queued = (await readLayout()).storageCreations.find(
          (entry) => entry.operationId === operationId,
        );
        assert.equal(queued.method, 'logical');
        assert.equal(queued.makePrimary, replace);
        assert.equal(queued.verifyData, !replace);
        const storageDiskBytes = async () =>
          (await diskBytes(databaseRoot)) + (await diskBytes(installed.scratch));
        const baselineBytes = await storageDiskBytes();
        let peak = baselineBytes;
        let lastSample = -Infinity;
        let stagedSnapshot = false;
        const sample = async () => {
          peak = Math.max(peak, await storageDiskBytes());
          stagedSnapshot ||= (await readdir(installed.scratch)).some((name) =>
            /^hh-storage-(baseline|restore)-/.test(name),
          );
        };
        const started = performance.now();
        const previousWorker = ready.workerPid;
        ready = await restart(ready, operationId, async () => {
          if (performance.now() - lastSample < 500) return;
          lastSample = performance.now();
          await sample();
        });
        assert.notEqual(ready.workerPid, previousWorker);
        const startup = JSON.parse(await readFile(startupPath, 'utf8'));
        assert.equal(startup.workerPid, ready.workerPid);
        assert.equal(startup.storageStartupOperationId, operationId);
        assert.ok(startup.migration?.phase);
        await sample();
        assert.equal(stagedSnapshot, false);
        await t.waitFor(() =>
          assert.ok(
            events.some(
              (event) =>
                event.operationId === operationId && event.event === 'storage.creation_verified',
            ),
          ),
        );
        const { copied, checked, verified } = assertCreationEvents(events, operationId, true, {
          minimumRows: 1,
          verificationDuringCopy: replace,
        });
        const from = replace ? 'SQLite v1 to v2' : 'SQLite v2 to v2';
        const verification =
          verified.elapsedMs === undefined ? 'during copy' : `${verified.elapsedMs} ms`;
        t.diagnostic(
          `${from} logical copy: ${copied.elapsedMs} ms, check ${checked.elapsedMs} ms, ` +
            `${checked.rowCount} rows, ${checked.mainBytes} database bytes, ${checked.walBytes} WAL bytes, ` +
            `verification ${verification}, restart ${Math.round(performance.now() - started)} ms, ` +
            `${peak - baselineBytes} extra allocated bytes at sampled peak`,
        );
        return pending.id;
      }

      const beforeUpgrade = Date.now();
      first = await initializeSplit({ replace: true });
      const upgraded = await assertLayout(first, [first]);
      const scheduled = upgraded.layout.scheduledRetirements.find(
        ({ targetId }) => targetId === legacy,
      );
      assert.ok(scheduled);
      assert.ok(scheduled.retireAt >= beforeUpgrade + legacyWriteWindowMs);
      assert.ok(
        !upgraded.snapshot.instances.find(({ id }) => id === legacy).actions.includes('cleanup'),
      );
      assert.deepEqual(await diskIdentity(sourcePath), sourceIdentity);
      await assertTasks();
      second = await initializeSplit({ replace: false });
      await assertLayout(first, [first, second]);
      await assertTasks();

      async function switchPrimary(from, to, online) {
        const previous = ready;
        const result = await issue({
          action: 'requestPrimary',
          targetId: to,
          ...(online && { online: true }),
        });
        if (online) {
          assert.equal(result.restartRequired, undefined);
          assert.equal(result.snapshot.primaryStorageId, to);
          assert.equal(JSON.parse(await readFile(readyPath, 'utf8')).workerPid, previous.workerPid);
        } else {
          assert.equal(result.restartRequired, true);
          assert.equal(result.snapshot.primaryStorageId, from);
          assert.equal(result.snapshot.publication.state, 'pending');
          ready = await restart(previous);
          assert.notEqual(ready.workerPid, previous.workerPid);
        }
        const { snapshot } = await assertLayout(to, [first, second]);
        assert.equal(snapshot.publication.targetId, to);
        assert.equal(snapshot.publication.state, 'committed');
        await assertTasks();
      }

      await switchPrimary(first, second, true);
      const [toUpdate, toDelete] = expectedTasks;
      const updated = await task({
        action: 'update',
        taskId: toUpdate.taskId,
        expectedRevision: toUpdate.revision,
        patch: { title: 'Task updated on the second v2 primary' },
      });
      assert.equal(updated.revision, toUpdate.revision + 1);
      assert.equal(
        (
          await task({
            action: 'delete',
            taskId: toDelete.taskId,
            expectedRevision: toDelete.revision,
          })
        ).status,
        'deleted',
      );
      expectedTasks.splice(0, 2, {
        taskId: updated.taskId,
        title: updated.title,
        revision: updated.revision,
      });
      await addTask('Task written from the second v2 primary');
      await switchPrimary(second, first, false);
      await addTask('Task written from the first v2 primary');
      await switchPrimary(first, second, false);
      await switchPrimary(second, first, true);

      beforeDesktopRestart = ready;
      desktopSwitchOperationId = randomUUID();
      const result = await issue(
        { action: 'requestPrimary', targetId: second },
        desktopSwitchOperationId,
      );
      assert.equal(result.restartRequired, true);
      assert.equal(result.snapshot.publication.state, 'pending');
      await relaunch();
      assert.equal(
        JSON.parse(await readFile(readyPath, 'utf8')).workerPid,
        beforeDesktopRestart.workerPid,
      );
      assert.equal((await readLayout()).primaryStorageId, first);
    });

    await withPackagedHost(t, installed, 'serve', async (worker) => {
      ready = worker;
      assert.notEqual(ready.hostPid, beforeDesktopRestart.hostPid);
      assert.notEqual(ready.workerPid, beforeDesktopRestart.workerPid);
      const { snapshot } = await assertLayout(second, [first, second]);
      assert.equal(snapshot.publication.operationId, desktopSwitchOperationId);
      assert.equal(snapshot.publication.state, 'committed');
      await assertTasks();
      await addTask('Task written after the split layout reopened');
      await assertTasks();
    });
    assert.deepEqual(await diskIdentity(sourcePath), sourceIdentity);
    usingDatabase(pathToFileURL(sourcePath).href + '?mode=ro&immutable=1', true, (database) =>
      assert.deepEqual(
        database
          .prepare('SELECT task_id AS taskId, title, revision FROM tasks WHERE goal_id=?')
          .all(goalId)
          .map((row) => ({ ...row }))
          .sort(byTaskId),
        [...expectedTasks].sort(byTaskId),
      ),
    );
    const agentCount = await assertSplitTasks(databaseRoot, first, goalId, expectedTasks);
    assert.equal(await assertSplitTasks(databaseRoot, second, goalId, expectedTasks), agentCount);
    t.diagnostic('SQLite v2 files per active instance: ' + (1 + agentCount * splitAgentFiles.size));
  },
);
