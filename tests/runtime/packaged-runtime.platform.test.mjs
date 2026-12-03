import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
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
  return { directory, resources, executable, entry, options, scratch };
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

async function withPackagedHost(t, installed, mode, scenario, { closeLogPipe = false, architecture } = {}) {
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
    async function waitForWorker(previousPid) {
      let ready;
      await t.waitFor(
        async () => {
          assert.equal(child.exitCode, null, stderr);
          assert.equal(child.signalCode, null, stderr);
          ready = JSON.parse(await readFile(file, 'utf8'));
          assert.equal(ready.nonce, nonce);
          assert.equal(ready.hostPid, child.pid);
          assert.ok(ready.workerPid && ready.workerPid !== previousPid);
        },
        { timeout: 40_000, interval: 50 },
      );
      return ready;
    }
    await scenario(await waitForWorker(), async (previous) => {
      child.stdin.write(JSON.stringify({ kind: 'apply_storage_primary' }) + '\n');
      return waitForWorker(previous.workerPid);
    });
    if (closeLogPipe) child.stderr.destroy();
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

async function launchAndClose(t, installed, mode, closeLogPipe = false, architecture) {
  await withPackagedHost(t, installed, mode, async (ready) => {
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
  }, { closeLogPipe, architecture });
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
      insert.run('fixture', 'fixture', 'fixture', fixtureCollection, String(i), fixtureValue);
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
      'SELECT count(*) AS rows FROM records WHERE collection = ? AND value = ?',
    );
    assert.equal(fixture.get(fixtureCollection, fixtureValue).rows, fixtureRows);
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
    const sizes = await Promise.all(
      (await readdir(path)).map((name) => diskBytes(join(path, name))),
    );
    return sizes.reduce((total, size) => total + size, 0);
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
  assert.equal(response.status, 200, path + ' ' + JSON.stringify(output));
  return output;
}

test(
  'the packaged host migrates SQLite data, switches both ways and cleans up a retired instance',
  { ...mac, timeout: 150_000 },
  async (t) => {
    const installed = await installation(t, process.env.HH_TEST_DESKTOP_APP);
    const dataRoot = await configureInstallation(installed);
    const databaseRoot = join(dataRoot, 'db');
    const firstPath = join(databaseRoot, 'pa.sqlite');
    const instancePath = (id) => join(databaseRoot, 'instances', id, 'pa.sqlite');
    const readLayout = async () => JSON.parse(await readFile(join(dataRoot, 'db.json'), 'utf8'));

    let ready;
    const storage = (command) =>
      requestJson(ready, '/_hh/runtime/storage-instances', command, ready.storageControlToken);
    const list = async () => (await storage({ action: 'list' })).snapshot;
    const issue = async (command) =>
      storage({
        ...command,
        operationId: randomUUID(),
        expectedRevision: (await list()).configRevision,
      });
    const createInstance = async (knownIds) => {
      const { snapshot } = await issue({ action: 'create', format: sqliteFormat, config: {} });
      const instance = snapshot.instances.find(({ id }) => !knownIds.includes(id));
      assert.equal(instance?.state, 'ready');
      assert.ok(instance.actions.includes('migrate'));
      assert.ok((await stat(instancePath(instance.id))).isFile());
      return instance.id;
    };
    const caughtUp = (id, sample = async () => {}) =>
      t.waitFor(
        async () => {
          await sample();
          const instance = (await list()).instances.find((entry) => entry.id === id);
          assert.equal(instance?.progress, 'caught_up');
          assert.ok(instance.actions.includes('requestPrimary'));
        },
        { timeout: 30_000, interval: 50 },
      );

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
      assert.ok(goalId);
      taskPath = '/v1/goals/' + goalId + '/tasks';
      edited = await createTask('Task kept across both switches');
      removed = await createTask('Task deleted on the second primary');
    });
    const schemaVersion = seedSnapshotFixture(firstPath);
    const sourceBytes = (await stat(firstPath)).size;
    const firstIdentity = await diskIdentity(firstPath);

    let second;
    let third;
    let expectedTasks;
    await withPackagedHost(t, installed, 'serve', async (worker, applyPrimary) => {
      ready = worker;
      assert.equal((await list()).primaryStorageId, first);
      await assertRoutedTasks([edited, removed]);
      const storageDiskBytes = async () =>
        (await diskBytes(databaseRoot)) + (await diskBytes(installed.scratch));
      const initialDiskBytes = await storageDiskBytes();
      let peakDiskBytes = initialDiskBytes;
      const sampleDisk = async () => {
        peakDiskBytes = Math.max(peakDiskBytes, await storageDiskBytes());
      };
      second = await createInstance([first]);
      const secondPath = instancePath(second);
      const secondIdentity = await diskIdentity(secondPath);
      assert.notDeepEqual(secondIdentity, firstIdentity);

      const migrationStart = performance.now();
      await issue({ action: 'migrate', targetId: second });
      const duringMigration = [];
      for (const title of ['First write after enrollment', 'Second write after enrollment']) {
        duringMigration.push(await createTask(title));
        await sampleDisk();
        await delay(50);
      }
      await caughtUp(second, sampleDisk);
      t.diagnostic(
        `SQLite fixture: schema ${schemaVersion}, ${sourceBytes} source bytes, ${fixtureRows} synthetic records, ` +
          `${Math.round(performance.now() - migrationStart)} ms to observe catch-up, ` +
          `${peakDiskBytes - initialDiskBytes} extra allocated bytes at sampled peak`,
      );

      third = await createInstance([first, second]);
      await issue({ action: 'migrate', targetId: third });
      await caughtUp(third);
      await caughtUp(second);

      async function switchPrimary(from, to, path, identity, beforeRestart) {
        const publication = await issue({ action: 'requestPrimary', targetId: to });
        assert.equal(publication.restartRequired, true);
        assert.equal(publication.snapshot.primaryStorageId, from);
        assert.equal(publication.snapshot.publication.state, 'pending');
        if (beforeRestart) await beforeRestart();
        const start = performance.now();
        const original = ready;
        ready = await applyPrimary(original);
        assert.notEqual(ready.storageControlToken, original.storageControlToken);
        const snapshot = await list();
        assert.equal(snapshot.primaryStorageId, to);
        assert.equal(snapshot.publication.targetId, to);
        assert.equal(snapshot.publication.state, 'committed');
        assert.equal((await readLayout()).primaryStorageId, to);
        assert.deepEqual(await diskIdentity(path), identity);
        t.diagnostic(
          `Packaged worker restart ${from} → ${to}: ${Math.round(performance.now() - start)} ms to verify published primary`,
        );
      }

      await switchPrimary(first, second, secondPath, secondIdentity, async () => {
        duringMigration.push(await createTask('Late write after the primary switch was requested'));
        assert.equal((await list()).primaryStorageId, first);
      });
      await assertRoutedTasks([edited, removed, ...duringMigration]);
      const updated = await task({
        action: 'update',
        taskId: edited.taskId,
        expectedRevision: edited.revision,
        patch: { title: 'Existing task updated while the second instance was primary' },
      });
      assert.equal(updated.taskId, edited.taskId);
      assert.equal(updated.revision, edited.revision + 1);
      assert.equal(updated.title, 'Existing task updated while the second instance was primary');
      const deletion = await task({
        action: 'delete',
        taskId: removed.taskId,
        expectedRevision: removed.revision,
      });
      assert.equal(deletion.status, 'deleted');
      const added = await createTask('Task created while the second instance was primary');
      expectedTasks = [
        { taskId: updated.taskId, title: updated.title, revision: updated.revision },
        ...duringMigration,
        added,
      ];
      await assertRoutedTasks(expectedTasks);
      await caughtUp(first);
      await caughtUp(third);
      await switchPrimary(second, first, firstPath, firstIdentity);
      await caughtUp(second);
      await caughtUp(third);
      await assertRoutedTasks(expectedTasks);

      const { snapshot: retired } = await issue({ action: 'retire', targetId: second });
      assert.equal(retired.primaryStorageId, first);
      assert.equal(retired.instances.find(({ id }) => id === second)?.state, 'retired');
      assert.deepEqual(await diskIdentity(secondPath), secondIdentity);
      assertStoredTasks(secondPath, goalId, expectedTasks, schemaVersion);
      const eligible = retired.instances.find(({ id }) => id === second);
      assert.ok(eligible.actions.includes('cleanup'));
      const { snapshot: cleaned } = await issue({ action: 'cleanup', targetId: second });
      assert.equal(cleaned.primaryStorageId, first);
      assert.ok(!cleaned.instances.find(({ id }) => id === second)?.actions.includes('cleanup'));
      for (const name of ['pa.sqlite', 'pa.sqlite-wal', 'pa.sqlite-shm', 'pa.sqlite-journal']) {
        await assert.rejects(stat(join(dirname(secondPath), name)), { code: 'ENOENT' });
      }
      assert.deepEqual(await diskIdentity(firstPath), firstIdentity);
      assert.ok((await stat(instancePath(third))).isFile());
      await assertRoutedTasks(expectedTasks);
    });

    await withPackagedHost(t, installed, 'serve', async (worker) => {
      ready = worker;
      const reopened = await list();
      assert.equal(reopened.primaryStorageId, first);
      assert.ok(!reopened.instances.find(({ id }) => id === second)?.actions.includes('cleanup'));
      await caughtUp(third);
      await assertRoutedTasks(expectedTasks);
    });
    const layout = await readLayout();
    assert.equal(layout.primaryStorageId, first);
    assert.deepEqual(layout.activeStorages.map(({ id }) => id).sort(), [first, third].sort());
    await assert.rejects(stat(instancePath(second)), { code: 'ENOENT' });
    assertStoredTasks(firstPath, goalId, expectedTasks, schemaVersion);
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
