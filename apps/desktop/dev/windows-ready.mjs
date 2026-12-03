import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function readStartupFile(data, name) {
  const contents = await readFile(join(data, name), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  return contents && JSON.parse(contents);
}

export async function waitForReady(
  data,
  nonce,
  child,
  expectedPid,
  includeStorageControl = false,
  onMigration,
  startedAt = Date.now(),
) {
  const started = performance.now() - Math.max(0, Date.now() - startedAt);
  let timeoutMs = 90_000;
  let lastProgress;
  const remaining = () => started + timeoutMs - performance.now();
  const timeout = () =>
    new Error(timeoutMs === 600_000 ? 'runtime_migration_startup_timeout' : 'runtime_not_ready');
  while (child.exitCode === null && child.signalCode === null) {
    const startup = await readStartupFile(data, 'desktop-startup.json');
    const progress = startup?.migration;
    if (
      startup?.nonce === nonce &&
      startup.hostPid === (expectedPid ?? child.pid) &&
      Number.isSafeInteger(startup.workerPid) &&
      startup.workerPid > 0 &&
      ['schema', 'copy', 'check', 'verify'].includes(progress?.phase)
    ) {
      timeoutMs = 600_000;
      const update = JSON.stringify({
        ...progress,
        phaseStartedAt: startup.migrationPhaseStartedAt,
      });
      if (lastProgress !== update) {
        lastProgress = update;
        onMigration?.(update);
      }
    }
    if (remaining() <= 0) throw timeout();

    const ready = await readStartupFile(data, 'desktop-ready.json');
    if (ready && ready.nonce === nonce) {
      if (expectedPid !== undefined && expectedPid !== ready.hostPid)
        throw new Error('unexpected_worker_pid');
      const url = new URL(ready.config.url);
      if (
        url.protocol !== 'http:' ||
        url.hostname !== '127.0.0.1' ||
        url.username ||
        url.password ||
        !url.port ||
        typeof ready.config.token !== 'string' ||
        !ready.config.token
      )
        throw new Error('invalid_runtime_connection');
      const timeToAuthenticate = remaining();
      if (timeToAuthenticate <= 0) throw timeout();
      const response = await fetch(new URL('/v1/auth/session', url), {
        headers: { authorization: 'Bearer ' + ready.config.token },
        redirect: 'error',
        signal: AbortSignal.timeout(Math.min(5000, Math.ceil(timeToAuthenticate))),
      }).catch((error) => {
        if (remaining() <= 0) throw timeout();
        throw error;
      });
      await response.body?.cancel();
      if (remaining() <= 0) throw timeout();
      if (!response.ok) throw new Error('runtime_authentication_failed');
      if (!includeStorageControl) return ready.config;
      return {
        connection: ready.config,
        storageControlToken: /^[a-f0-9]{64}$/.test(ready.storageControlToken ?? '')
          ? ready.storageControlToken
          : undefined,
      };
    }
    await delay(150);
  }
  if (child.exitCode !== null) return child.exitCode;
  throw new Error('runtime_not_ready');
}
