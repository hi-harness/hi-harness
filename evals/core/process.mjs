import { fork } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The parent owns the temporary root even if the worker fails to initialize.
export async function dispatch(job, signal, environment, record) {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-eval-'));
  try {
    return await new Promise((resolve) => {
      const child = fork(new URL('./worker.mjs', import.meta.url), [], {
        cwd,
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        execArgv: [],
        env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, ...environment },
      });
      record?.('engineering', 'worker.started', {
        builder: job.environment.builder,
        adapter: job.adapter,
      });
      let result,
        reason,
        kill,
        done = false;
      function stop(why) {
        if (reason) return;
        reason = why;
        record?.('engineering', 'worker.stopping', { reason });
        if (child.connected) child.send('abort', () => {});
        kill = setTimeout(() => child.kill('SIGKILL'), 3000);
      }
      const cancel = () => stop('cancelled');
      let timer = setTimeout(() => stop('setup_timeout'), 30000);
      signal?.addEventListener('abort', cancel, { once: true });
      child.on('message', (data) => {
        if (data.phase === 'trace') {
          record?.(data.channel, data.kind, data.fields);
          return;
        }
        if (data.phase === 'execute') {
          clearTimeout(timer);
          timer = setTimeout(() => stop('timeout'), job.window.observeUntilMs + 3000);
        } else if (data.phase === 'cleanup') {
          result = data.result;
          clearTimeout(timer);
          timer = setTimeout(() => stop('cleanup_timeout'), 10000);
        } else {
          result = data.result;
          done = data.phase === 'done';
        }
      });
      child.on('error', () => stop('worker_error'));
      child.once('close', (code, signalName) => {
        record?.('engineering', 'worker.closed', { code, signal: signalName, complete: done });
        clearTimeout(timer);
        clearTimeout(kill);
        signal?.removeEventListener('abort', cancel);
        if (reason || code !== 0 || !done)
          resolve({ ...result, status: 'unknown', reason: reason ?? 'worker_exit' });
        else resolve(result);
      });
      if (signal?.aborted) stop('cancelled');
      else
        child.send(job, (error) => {
          if (error) stop('ipc_error');
        });
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
    record?.('engineering', 'directory.removed');
  }
}
