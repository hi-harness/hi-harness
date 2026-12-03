import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

test(
  'supervised storage restart acknowledges progress and makes one bounded recovery attempt',
  { skip: process.platform === 'win32', timeout: 12_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'hh-startup-migration-protocol-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const worker = join(directory, 'worker.mjs');
    const monitor = join(directory, 'monitor.mjs');
    const host = join(directory, 'host.mjs');
    const supervisor = new URL(
      '../../distributions/local-host/dist/supervisor.js',
      import.meta.url,
    );
    const stateFile = join(directory, 'desktop-startup.json');
    const readyFile = join(directory, 'desktop-ready.json');

    await writeFile(
      worker,
      `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const ready = () => process.send({ type: 'hh.ready', ready: { canRestart: true } });
const loadState = () => JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
process.stdin.resume();
process.stdin.once('end', () => process.exit(0));
process.on('message', (message) => {
  if (message.type === 'hh.launch') {
    if (!message.input.storageStartupOperationId) {
      if (!loadState().recoveringStorageOperationId) ready();
      return;
    }
    process.send({ type: 'hh.startupMigrationStarted', progress: { phase: 'copy', completed: 1, total: 2 } });
  } else if (message.type === 'hh.applyStoragePrimary') {
    process.send({ type: 'hh.storageRestartReady', storageStartupOperationId: message.storageStartupOperationId },
      () => process.exit(78));
  } else if (message.type === 'hh.startupMigrationAcknowledged') {
    const state = loadState();
    assert.equal(state.workerPid, process.pid);
    assert.deepEqual(state.migration, { phase: 'copy', completed: 1, total: 2 });
    assert.equal(message.deadlineAt, state.startedAt + 600_000);
    assert.ok(message.remainingMs > 0 && message.remainingMs < 600_000);
    if (state.storageStartupOperationId === 'create.instance') ready();
  }
});
`,
    );
    await writeFile(monitor, "process.on('disconnect', () => process.exit(0));\n");
    await writeFile(
      host,
      `
import { writeFile } from 'node:fs/promises';
import { superviseRuntime } from ${JSON.stringify(supervisor.href)};
process.exitCode = await superviseRuntime({
  entry: ${JSON.stringify(worker)},
  directory: ${JSON.stringify(directory)},
  resources: ${JSON.stringify(directory)},
  setup: false,
  monitoringWorker: new URL('./monitor.mjs', import.meta.url),
  publishStartup: (state) => writeFile(${JSON.stringify(stateFile)}, JSON.stringify(state)),
  async prepare() {
    return {
      input: { env: {} },
      warnings: [],
      ready: (_, pid) => writeFile(${JSON.stringify(readyFile)}, JSON.stringify(pid)),
    };
  },
});
`,
    );

    const child = spawn(process.execPath, [host], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text));
    const exited = once(child, 'exit');
    t.after(async () => {
      child.stdin.end();
      await exited;
    });
    const waitForReplacement = async (previous) => {
      while (child.exitCode === null) {
        const text = await readFile(readyFile, 'utf8').catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
        const pid = Number(text);
        if (Number.isSafeInteger(pid) && pid > 0 && pid !== previous) return pid;
        await delay(25, undefined, { signal: t.signal });
      }
      assert.fail(stderr);
    };

    const previous = await waitForReplacement();
    child.stdin.write(
      '{"kind":"apply_storage_primary","storageStartupOperationId":"create.instance"}\n',
    );
    const replacement = await waitForReplacement(previous);
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(state.workerPid, replacement);
    assert.equal(state.storageStartupOperationId, 'create.instance');
    assert.deepEqual(state.migration, { phase: 'copy', completed: 1, total: 2 });
    const waitForState = async (matches) => {
      while (child.exitCode === null) {
        const state = await readFile(stateFile, 'utf8')
          .then(JSON.parse)
          .catch((error) => {
            if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
          });
        if (state && matches(state)) return state;
        await delay(25, undefined, { signal: t.signal });
      }
      assert.fail(stderr);
    };
    child.stdin.write(
      '{"kind":"apply_storage_primary","storageStartupOperationId":"abort.instance"}\n',
    );
    const migrating = await waitForState(
      (item) => item.storageStartupOperationId === 'abort.instance' && item.migration,
    );
    child.stdin.write(
      JSON.stringify({ kind: 'abort_startup', attemptId: migrating.attemptId }) + '\n',
    );
    const recovery = await waitForState(
      (item) => item.recoveringStorageOperationId === 'abort.instance' && item.workerPid,
    );
    assert.notEqual(recovery.attemptId, migrating.attemptId);
    assert.equal(recovery.migration, undefined);
    assert.equal(recovery.storageStartupOperationId, undefined);

    child.stdin.write(
      JSON.stringify({ kind: 'abort_startup', attemptId: migrating.attemptId }) + '\n',
    );
    await delay(50);
    assert.equal(child.exitCode, null);
    child.stdin.write(
      JSON.stringify({ kind: 'abort_startup', attemptId: recovery.attemptId }) + '\n',
    );
    assert.deepEqual(await exited, [79, null], stderr);
  },
);

test(
  'a selected preparation timeout leaves a fresh host free to reopen the published layout',
  { timeout: 9_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'hh-stalled-startup-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const monitor = join(directory, 'monitor.mjs');
    const host = join(directory, 'host.mjs');
    const worker = join(directory, 'worker.mjs');
    const stateFile = join(directory, 'desktop-startup.json');
    const supervisor = new URL(
      '../../distributions/local-host/dist/supervisor.js',
      import.meta.url,
    );
    await writeFile(monitor, "process.on('disconnect', () => process.exit(0));\n");
    await writeFile(
      worker,
      `
import assert from 'node:assert/strict';
process.stdin.resume();
process.stdin.once('end', () => process.exit(0));
process.on('message', (message) => {
  assert.equal(message.type, 'hh.launch');
  assert.equal(message.input.storageStartupOperationId, undefined);
  process.send({ type: 'hh.ready', ready: { canRestart: true } });
});
`,
    );
    await writeFile(
      host,
      `
import { writeFile } from 'node:fs/promises';
import { superviseRuntime } from ${JSON.stringify(supervisor.href)};
const selected = process.argv[2] === 'selected';
process.exitCode = await superviseRuntime({
  entry: ${JSON.stringify(worker)},
  directory: ${JSON.stringify(directory)},
  resources: ${JSON.stringify(directory)},
  setup: false,
  ...(selected ? { startedAt: Date.now() - 89_000, storageStartupOperationId: 'prepare.instance' } : {}),
  monitoringWorker: new URL('./monitor.mjs', import.meta.url),
  publishStartup: (state) => writeFile(${JSON.stringify(stateFile)}, JSON.stringify(state)),
  async prepare() {
    if (selected) {
      console.log('preparing');
      await new Promise(() => {});
    }
    return { input: { env: {} }, warnings: [], async ready() { console.log('ready'); } };
  },
});
`,
    );
    const child = spawn(process.execPath, [host, 'selected'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const exited = once(child, 'exit');
    t.after(async () => {
      child.stdin.end();
      await exited;
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text));
    const [code, signal] = await exited;
    assert.deepEqual([code, signal], [79, null]);
    assert.equal(stdout, 'preparing\n');
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(state.workerPid, undefined);
    assert.equal(state.migration, undefined);
    assert.equal(state.storageStartupOperationId, 'prepare.instance');

    const recovery = spawn(process.execPath, [host], { stdio: ['pipe', 'pipe', 'inherit'] });
    const recovered = once(recovery, 'exit');
    t.after(async () => {
      recovery.stdin.end();
      await recovered;
    });
    let recoveryOutput = '';
    recovery.stdout.setEncoding('utf8').on('data', (text) => (recoveryOutput += text));
    while (!recoveryOutput.includes('ready\n') && recovery.exitCode === null)
      await delay(25, undefined, { signal: t.signal });
    assert.match(recoveryOutput, /ready/);
    const reopened = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.notEqual(reopened.attemptId, state.attemptId);
    assert.ok(reopened.workerPid);
    assert.equal(reopened.storageStartupOperationId, undefined);
    recovery.stdin.end();
    assert.deepEqual(await recovered, [0, null]);
  },
);
