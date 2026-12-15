import { pathToFileURL } from 'node:url';
import { moduleRef } from './files.mjs';

async function load(group, name, hash) {
  const { path } = await moduleRef(group, name, hash);
  return import(pathToFileURL(path).href);
}

async function run(job, signal) {
  const result = { status: 'unknown' };
  let phase = 'setup';
  const started = performance.now();
  let handle;
  try {
    const { open } = await load('environments', job.environment.builder, job.environmentHash);
    const { execute } = await load('adapters', job.adapter, job.adapterHash);
    handle = await open(job.environment, {
      directory: process.cwd(),
      signal,
      trialId: job.trialId,
    });
    result.setupMs = performance.now() - started;
    if (handle.unsupported)
      return Object.assign(result, { status: 'not_executed', reason: handle.unsupported });
    phase = 'execute';
    process.send({ phase });
    const begin = performance.now();
    try {
      signal.throwIfAborted();
      const capture = (observation) => {
        result.observation = observation;
        if (process.connected) process.send({ phase: 'progress', result });
      };
      const { observation, usage } = await execute(handle, job.input, {
        signal,
        window: job.window,
        capture,
      });
      result.observation = observation;
      result.usage = usage;
      result.status = 'observed';
    } finally {
      result.elapsedMs = performance.now() - begin;
    }
  } catch (error) {
    result.reason = signal.aborted ? 'cancelled' : phase + '_failed';
    if (error.code === 'ERR_MODULE_NOT_FOUND') result.reason = 'build_unavailable';
    if (error.status) result.httpStatus = error.status;
  } finally {
    if (process.connected) process.send({ phase: 'cleanup', result });
    try {
      await handle?.close?.();
    } catch {
      result.status = 'unknown';
      result.reason = 'cleanup_failed';
    }
  }
  return result;
}

const controller = new AbortController();
process.on('disconnect', () => controller.abort());
process.once('message', async (job) => {
  process.once('message', () => controller.abort());
  const result = await run(job, controller.signal);
  if (process.connected) process.send({ phase: 'done', result }, () => process.exit(0));
});
