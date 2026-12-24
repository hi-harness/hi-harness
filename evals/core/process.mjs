import { fork, execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { systemEnv } from './platform.mjs';
import { diagnostic } from './diagnostics.mjs';

const posix = process.platform !== 'win32';
function terminate(child, record) {
  if (!child.pid) return;
  try {
    if (posix) process.kill(-child.pid, 'SIGKILL');
    else
      execFileSync(
        join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'],
        { stdio: 'ignore', timeout: 3000, windowsHide: true },
      );
  } catch (error) {
    if (error.code === 'ESRCH') return;
    record?.('engineering', 'worker.tree_failed', diagnostic(error));
    child.kill('SIGKILL');
  }
}

// One watchdog at a time. An abort grants a bounded interval to enter
// cleanup. Once there, cleanup owns the deadline even after cancellation.
export function supervise(child, job, signal, record) {
  return new Promise((resolve) => {
    let result,
      reason,
      done = false,
      cleaning = false;
    let timer = setTimeout(() => stop('setup_timeout'), 30000);
    function force(why) {
      reason ??= why;
      record?.('engineering', 'worker.killing', { reason: why });
      terminate(child, record);
    }
    function stop(why) {
      if (reason || done) return;
      reason = why;
      record?.('engineering', 'worker.stopping', { reason });
      if (cleaning) return;
      clearTimeout(timer);
      timer = setTimeout(() => force('abort_timeout'), 3000);
      if (child.connected) child.send('abort', () => {});
    }
    const cancel = () => stop('cancelled');
    signal?.addEventListener('abort', cancel, { once: true });
    child.on('message', (data) => {
      switch (data.phase) {
        case 'trace':
          // The scheduler alone can write attempt lifecycle transitions.
          if (
            data.channel === 'engineering' &&
            typeof data.kind === 'string' &&
            data.kind.startsWith('attempt.')
          )
            record?.('engineering', 'trace.invalid', { reason: 'invalid_event' });
          else record?.(data.channel, data.kind, data.fields);
          break;
        case 'execute':
          if (reason || cleaning) break;
          clearTimeout(timer);
          timer = setTimeout(() => stop('timeout'), job.window.observeUntilMs + 3000);
          break;
        case 'cleanup':
          if (cleaning) break;
          cleaning = true;
          result = data.result;
          clearTimeout(timer);
          timer = setTimeout(() => force('cleanup_timeout'), 10000);
          break;
        case 'progress':
          result = data.result;
          break;
        case 'done':
          result = data.result;
          done = true;
          break;
      }
    });
    child.on('error', (error) => {
      record?.('engineering', 'worker.error', diagnostic(error));
      stop('worker_error');
    });
    child.once('close', (code, signalName) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      record?.('engineering', 'worker.closed', { code, signal: signalName, complete: done });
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
}

// The parent owns the temporary root and a dedicated POSIX process group.
export async function dispatch(job, signal, environment, record) {
  if (signal?.aborted) return { status: 'not_executed', reason: 'cancelled' };
  const cwd = await mkdtemp(join(tmpdir(), 'hh-eval-'));
  try {
    if (signal?.aborted) return { status: 'not_executed', reason: 'cancelled' };
    const child = fork(new URL('./worker.mjs', import.meta.url), {
      cwd,
      detached: posix,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      execArgv: [],
      env: { ...systemEnv(), PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, ...environment },
    });
    record?.('engineering', 'worker.started', {
      builder: job.environment.builder,
      adapter: job.adapter,
    });
    return await supervise(child, job, signal, record);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    record?.('engineering', 'directory.removed');
  }
}
