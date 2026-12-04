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
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { storageDesktopRestartExitCode } from '../../apps/runtime-service/dist/launch/control.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';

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
  { closeLogPipe = false, architecture, startupOperationId } = {},
) {
  const { directory, resources, executable, entry, options, startupWait } = installed;
  const nonce = randomUUID();
  const args = [entry, mode, directory, resources, nonce];
  const child = spawn(
    architecture ? '/usr/bin/arch' : executable,
    architecture ? ['-' + architecture, executable, ...args] : args,
    {
      ...options,
      env: {
        ...options.env,
        ...(startupOperationId && { HH_STORAGE_STARTUP_OPERATION_ID: startupOperationId }),
      },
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
      async (operationId) => {
        expectedExit = storageDesktopRestartExitCode;
        child.stdin.write(
          JSON.stringify({
            kind: 'apply_storage_primary',
            relaunchDesktop: true,
            ...(operationId && { storageStartupOperationId: operationId }),
          }) + '\n',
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
        if (
          event.event.startsWith('storage.creation_') ||
          event.event === 'storage.startup_migration_skipped'
        )
          events.push(event);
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

function usingDatabase(path, readOnly, inspect) {
  const database = new DatabaseSync(path, { readOnly });
  try {
    return inspect(database);
  } finally {
    database.close();
  }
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

function assertCreationEvents(events, operationId, verifyData) {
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
  assert.ok(Number.isSafeInteger(checked.rowCount) && checked.rowCount > 0);
  for (const entry of [copied, checked]) {
    assert.ok(Number.isFinite(entry.elapsedMs) && entry.elapsedMs >= 0);
  }
  if (verifyData) assert.ok(Number.isFinite(verified.elapsedMs) && verified.elapsedMs >= 0);
  return { copied, checked, verified };
}

test(
  'the packaged public host preserves legacy SQLite when the v1 plugin is unavailable',
  {
    ...mac,
    skip: mac.skip || distribution.package !== '@hh/distribution-public',
    timeout: realStorageSource ? 2 * migrationStartupWait + 120_000 : 90_000,
  },
  async (t) => {
    const installed = await installation(t, process.env.HH_TEST_DESKTOP_APP);
    const dataRoot = await configureInstallation(installed);
    const legacyPath = join(dataRoot, 'db', 'pa.sqlite');
    const legacyId = 'standard-sqlite-1-001';
    const collection = 'installed-storage-fixture';
    const key = 'old-record';
    const value = 'synthetic legacy record';
    if (realStorageSource) {
      t.after(await copyClosedFixture(realStorageSource, legacyPath));
    } else {
      const legacy = await openSqliteStorage({ dataRoot, exclusive: true });
      try {
        const scope = { tenantId: 'fixture', accountId: 'fixture', agentId: 'fixture' };
        await legacy.transaction({ scope, principalId: 'fixture' }, (tx) =>
          tx.put(collection, { id: key, expectedRevision: null, value }),
        );
      } finally {
        await legacy.close();
      }
    }
    const before = await stat(legacyPath, { bigint: true });
    const readLayout = async () => JSON.parse(await readFile(join(dataRoot, 'db.json'), 'utf8'));
    let primaryId;
    await withPackagedHost(t, installed, 'serve', async (ready, _restart, events) => {
      const response = await requestJson(
        ready,
        '/_hh/runtime/storage-instances',
        { action: 'list' },
        ready.storageControlToken,
      );
      const layout = await readLayout();
      primaryId = response.snapshot.primaryStorageId;
      assert.equal(layout.primaryStorageId, primaryId);
      assert.deepEqual(
        response.snapshot.formats
          .filter(({ format }) => format === 'sqlite')
          .map(({ formatVersion }) => formatVersion),
        [2],
      );
      assert.equal(layout.activeStorages.find(({ id }) => id === primaryId)?.formatVersion, 2);
      assert.equal(layout.activeStorages.find(({ id }) => id === legacyId)?.formatVersion, 1);
      assert.deepEqual(layout.synchronousStorageIds ?? [primaryId], [primaryId]);
      assert.equal(layout.scheduledRetirements?.length ?? 0, 0);
      assert.equal(layout.cleanupOperations?.length ?? 0, 0);
      await t.waitFor(() =>
        assert.ok(events.some(({ event }) => event === 'storage.startup_migration_skipped')),
      );
      const warning = events.find(({ event }) => event === 'storage.startup_migration_skipped');
      assert.equal(warning.reason, 'v1_backend_not_registered');
      assert.equal(warning.sourceId, legacyId);
      assert.equal(warning.targetId, primaryId);
    });
    await withPackagedHost(t, installed, 'serve', async () => {
      const layout = await readLayout();
      assert.equal(layout.primaryStorageId, primaryId);
      assert.equal(
        layout.activeStorages.filter(({ formatVersion }) => formatVersion === 2).length,
        1,
      );
    });
    const after = await stat(legacyPath, { bigint: true });
    for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'])
      assert.equal(after[field], before[field]);
    if (!realStorageSource) {
      usingDatabase(pathToFileURL(legacyPath).href + '?mode=ro&immutable=1', true, (database) =>
        assert.equal(
          database
            .prepare('SELECT value FROM records WHERE collection=? AND id=?')
            .get(collection, key)?.value,
          JSON.stringify(value),
        ),
      );
    }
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

const splitSqliteFormat = { type: 'standard', format: 'sqlite', formatVersion: 2 };
test(
  'storage creation completes after the desktop relaunches with its operation ID',
  mac,
  async (t) => {
    const installed = await installation(t, process.env.HH_TEST_DESKTOP_APP);
    await configureInstallation(installed);
    const operationId = randomUUID();
    const storage = (ready, command) =>
      requestJson(ready, '/_hh/runtime/storage-instances', command, ready.storageControlToken);
    await withPackagedHost(t, installed, 'serve', async (ready, _restart, _events, relaunch) => {
      const { snapshot } = await storage(ready, { action: 'list' });
      const status = await storage(ready, {
        action: 'create',
        expectedRevision: snapshot.configRevision,
        operationId,
        format: splitSqliteFormat,
        config: {},
        makePrimary: true,
      });
      assert.equal(status.restartRequired, true);
      assert.equal(status.storageStartupOperationId, operationId);
      await relaunch(operationId);
    });
    await withPackagedHost(
      t,
      installed,
      'serve',
      async (ready) => {
        const { snapshot } = await storage(ready, { action: 'list', includeLocalDetails: true });
        assert.equal(snapshot.instances.length, 2);
        const primary = snapshot.instances.find(({ id }) => id === snapshot.primaryStorageId);
        assert.equal(primary.state, 'ready');
        assert.notEqual(primary.id, 'standard-sqlite-2-001');
        assert.ok(primary.local.usage.databases >= 1);
      },
      { startupOperationId: operationId },
    );
  },
);

const splitAgentFiles = new Map([
  ['pa.sqlite', 'pa_core_records'],
  ['events.sqlite', 'event_records'],
  ['conversations.sqlite', 'conversation_records'],
  ['stats.sqlite', 'usage_records'],
  ['memory.sqlite', 'memory_records'],
]);

async function locateSplitLayout(databaseRoot, id) {
  const instance = join(databaseRoot, 'instances', id);
  const { directory } = JSON.parse(await readFile(join(instance, 'layout.json'), 'utf8'));
  assert.match(directory, /^layout-[a-f0-9-]{36}$/);
  return join(instance, directory);
}

async function assertSplitTasks(databaseRoot, id, goalId, expectedTasks) {
  const layout = await locateSplitLayout(databaseRoot, id);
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
  'the packaged host copies and switches synchronous SQLite v2 instances',
  { ...mac, timeout: 210_000 },
  async (t) => {
    const installed = await installation(t, process.env.HH_TEST_DESKTOP_APP);
    const dataRoot = await configureInstallation(installed);
    const databaseRoot = join(dataRoot, 'db');
    const readLayout = async () => JSON.parse(await readFile(join(dataRoot, 'db.json'), 'utf8'));
    const readyPath = join(installed.directory, 'desktop-ready.json');
    const startupPath = join(installed.directory, 'desktop-startup.json');
    const expectedTasks = [];
    let goalId;
    let taskPath;
    let ready;
    let first;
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
      first = snapshot.primaryStorageId;
      assert.equal(snapshot.instances.find(({ id }) => id === first)?.formatVersion, 2);
      ({ goalId } = await requestJson(ready, '/v1/goals', {
        title: 'SQLite v2 acceptance fixture',
        description: 'Observe copied and synchronously written tasks through the Runtime.',
      }));
      assert.ok(goalId);
      taskPath = '/v1/goals/' + goalId + '/tasks';
      await addTask('Task kept across switches');
      await addTask('Task removed after a switch');
    });
    const firstPath = join(await locateSplitLayout(databaseRoot, first), 'shared.sqlite');
    const firstIdentity = await diskIdentity(firstPath);
    let second;
    async function assertLayout(primary, ids) {
      const layout = await readLayout();
      const snapshot = await list();
      assert.equal(snapshot.primaryStorageId, primary);
      assert.equal(layout.primaryStorageId, primary);
      assert.deepEqual(layout.activeStorages.map(({ id }) => id).sort(), [...ids].sort());
      const synchronous = layout.synchronousStorageIds ?? [primary];
      assert.deepEqual([...synchronous].sort(), [...ids].sort());
      for (const id of ids) {
        const instance = snapshot.instances.find((entry) => entry.id === id);
        assert.equal(instance?.state, 'ready');
        assert.equal(instance.formatVersion, 2);
        assert.ok(!instance.actions.includes('migrate'));
      }
      return { snapshot, layout };
    }
    let beforeDesktopRestart;
    let desktopSwitchOperationId;
    await withPackagedHost(t, installed, 'serve', async (worker, restart, events, relaunch) => {
      ready = worker;
      async function initializeSplit() {
        const before = await list();
        const available = before.formats.find(
          ({ format, formatVersion }) => format === 'sqlite' && formatVersion === 2,
        );
        assert.ok(available);
        assert.equal(available.physicalCopyAvailable, undefined);
        assert.notEqual(available.makePrimaryRequired, true);
        const operationId = randomUUID();
        const result = await issue(
          {
            action: 'create',
            format: splitSqliteFormat,
            config: {},
            verifyData: true,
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
        assert.equal(queued.makePrimary, false);
        assert.equal(queued.verifyData, true);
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
        const { copied, checked, verified } = assertCreationEvents(events, operationId, true);
        const verification =
          verified.elapsedMs === undefined ? 'during copy' : `${verified.elapsedMs} ms`;
        t.diagnostic(
          `SQLite v2 logical copy: ${copied.elapsedMs} ms, check ${checked.elapsedMs} ms, ` +
            `${checked.rowCount} rows, ${checked.mainBytes} database bytes, ${checked.walBytes} WAL bytes, ` +
            `verification ${verification}, restart ${Math.round(performance.now() - started)} ms, ` +
            `${peak - baselineBytes} extra allocated bytes at sampled peak`,
        );
        return pending.id;
      }

      second = await initializeSplit();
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
    assert.deepEqual(await diskIdentity(firstPath), firstIdentity);
    const agentCount = await assertSplitTasks(databaseRoot, first, goalId, expectedTasks);
    assert.equal(await assertSplitTasks(databaseRoot, second, goalId, expectedTasks), agentCount);
    t.diagnostic('SQLite v2 files per active instance: ' + (1 + agentCount * splitAgentFiles.size));

    await withPackagedHost(t, installed, 'serve', async (worker) => {
      ready = worker;
      const { snapshot: retired } = await issue({ action: 'retire', targetId: first });
      const retiredInstance = retired.instances.find(({ id }) => id === first);
      assert.equal(retiredInstance?.state, 'retired');
      assert.ok(retiredInstance.actions.includes('cleanup'));
      assert.deepEqual(await diskIdentity(firstPath), firstIdentity);
      await issue({ action: 'cleanup', targetId: first });
      await assertLayout(second, [second]);
      await assert.rejects(stat(firstPath), { code: 'ENOENT' });
      await assertTasks();
    });
  },
);
