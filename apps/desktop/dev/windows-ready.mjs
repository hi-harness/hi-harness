import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function waitForReady(data, nonce, child, expectedPid, includeStorageControl = false) {
  const deadline = Date.now() + 90_000;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    const contents = await readFile(join(data, 'desktop-ready.json'), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    const ready = contents && JSON.parse(contents);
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
      const response = await fetch(new URL('/v1/auth/session', url), {
        headers: { authorization: 'Bearer ' + ready.config.token },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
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
