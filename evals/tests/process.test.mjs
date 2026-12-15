import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { freeze, seal } from '../core/archive.mjs';
import { discover, plan, select } from '../core/catalog.mjs';
import { root } from '../core/files.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { supervise } from '../core/process.mjs';
import { systemEnv } from '../core/platform.mjs';
import { diagnostic } from '../core/diagnostics.mjs';

test('offline scoring runs in a child with only the required OS environment', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh eval '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, 'archive');
  const suite = plan(select(await discover(), { case: ['events.delivery'] }));
  const manifest = await freeze(out, suite, { scoring: {} });
  const results = suite.execution.map(({ trialId, attemptId }) => ({
    trialId,
    attemptId,
    status: 'not_executed',
  }));
  await seal(out, results, manifest);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [join(root, 'run.mjs'), 'score', '--out', out],
    { env: systemEnv() },
  );
  assert.equal(JSON.parse(stdout).counts.not_executed, results.length);
});

async function cancel(hang) {
  const child = fork(new URL('./fixtures/slow-worker.mjs', import.meta.url), [], {
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: systemEnv(),
    execArgv: [],
  });
  const controller = new AbortController(),
    events = [];
  const result = await supervise(
    child,
    { hang, window: { observeUntilMs: 20000 } },
    controller.signal,
    (_, kind, fields) => {
      events.push({ kind, at: performance.now(), ...fields });
      if (kind === 'ready') controller.abort();
    },
  );
  assert.equal(result.reason, 'cancelled');
  return { result, events };
}

test(
  'cancellation allows slow cleanup and independently bounds a stuck process tree',
  { timeout: 22000 },
  async () => {
    const [slow, stuck] = await Promise.all([cancel(false), cancel(true)]);
    assert.equal(slow.result.clean, true);
    assert.equal(slow.events.at(-1).code, 0);
    const killed = stuck.events.find((e) => e.kind === 'worker.killing');
    assert.equal(killed.reason, 'cleanup_timeout');
    assert.ok(killed.at - stuck.events.find((e) => e.kind === 'ready').at >= 9900);
    assert.equal(stuck.events.at(-1).complete, false);
    const pid = stuck.result.descendant;
    assert.ok(pid > 0);
    // Give the OS time to reap the killed group.
    for (let n = 0; n < 40; n++) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        assert.equal(error.code, 'ESRCH');
        return;
      }
      await delay(50);
    }
    assert.fail('Descendant survived worker termination');
  },
);

test('diagnostics disclose fixed hints and local frames only', () => {
  const e = Object.assign(new TypeError('Bearer SECRET at /private/file'), {
    code: 'ESECRET',
    status: 503,
  });
  const info = diagnostic(e);
  assert.equal(info.errorName, 'TypeError');
  assert.equal(info.httpStatus, 503);
  assert.doesNotMatch(JSON.stringify(info), /SECRET|private|Bearer/);
  assert.equal(diagnostic(Error('Expected an empty account')).hint, 'account_not_empty');
  assert.equal(diagnostic({ code: 'EADDRINUSE' }).errorCode, 'EADDRINUSE');
});

test('Windows children inherit system paths without credentials', () => {
  const vars = {
    SystemRoot: 'root',
    COMSPEC: 'cmd',
    windir: 'windows',
    TOKEN: 'secret',
    HOME: 'user',
  };
  assert.deepEqual(systemEnv('win32', vars), {
    SystemRoot: 'root',
    COMSPEC: 'cmd',
    windir: 'windows',
  });
  assert.deepEqual(systemEnv('darwin', vars), {});
});
