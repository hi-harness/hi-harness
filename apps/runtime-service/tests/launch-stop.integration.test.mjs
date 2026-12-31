import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

test(
  'a supervised Runtime can stop while its parent is still preparing the launch message',
  { skip: process.platform === 'win32' },
  async (t) => {
    const entry = new URL('../dist/main.js', import.meta.url);
    const script = `
      import { runRuntimeService } from ${JSON.stringify(entry.href)};
      runRuntimeService();
      process.send({ waiting: process.listenerCount('message') > 0 });
    `;
    const child = spawn(
      process.execPath,
      ['--input-type=module', '--eval', script, '--', 'worker', '--supervised'],
      { stdio: ['pipe', 'ignore', 'pipe', 'ipc'] },
    );
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => (errors += chunk));
    const [ready] = await Promise.race([once(child, 'message'), exited]);
    assert.deepEqual(ready, { waiting: true }, errors);
    // Keep both stdin and IPC open, as a supervisor can do while publishing startup state.
    child.kill('SIGTERM');
    const result = await Promise.race([exited, delay(5_000, null, { ref: false })]);
    assert.deepEqual(result, [0, null], errors || 'worker did not stop before launch');
    assert.doesNotMatch(errors, /runtime_service\.start_failed/);
  },
);
