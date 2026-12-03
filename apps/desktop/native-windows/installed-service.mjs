import { accountPipe, takePipeKey, listenAccountPipe } from './account-pipe.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { waitForReady } from '../dev/windows-ready.mjs';

export async function runInstalledService(data, resources, pipe, edition) {
  const key = takePipeKey(pipe);
  let worker,
    transport,
    stopping = false;
  function stop() {
    stopping = true;
    transport?.close();
    worker?.stdin.end();
  }
  const commands = createInterface({ input: process.stdin });
  commands.once('close', stop);
  commands.on('line', (line) => {
    if (
      !stopping &&
      (line === '{"kind":"apply_embedding_settings"}' ||
        line === '{"kind":"apply_codex_account"}' ||
        line === '{"kind":"apply_storage_primary"}')
    )
      worker?.stdin.write(line + '\n');
  });
  let until = Date.now() + 12000;
  let originalServiceId;
  let readyLabel = 'ready ';
  try {
    while (!stopping) {
      const nonce = randomUUID();
      worker = spawn(
        process.execPath,
        [join(resources, 'app/dist/desktop.js'), 'serve', data, resources, nonce],
        {
          cwd: data,
          stdio: ['pipe', 'ignore', 'inherit'],
          windowsHide: true,
        },
      );
      worker.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE') throw error;
      });
      const closed = once(worker, 'close').then(([code]) => code ?? 1);
      const ready = await Promise.race([
        waitForReady(data, nonce, worker, worker.pid, true),
        closed,
      ]);
      if (typeof ready === 'number') {
        if (ready === 75 && Date.now() < until) {
          await delay(100);
          continue;
        }
        if (!stopping) throw new Error('runtime_exited_' + ready);
        return;
      }
      if (!stopping) {
        transport = accountPipe(ready.connection, data, key, {
          requiresLogin: true,
          allowLocal: edition === 'public',
          ownsManagementTarget: true,
          storageControlToken: ready.storageControlToken,
        });
        if (originalServiceId && originalServiceId !== transport.serviceId)
          throw new Error('runtime_workspace_changed');
        await listenAccountPipe(transport, pipe, readyLabel);
        originalServiceId = transport.serviceId;
      }
      const code = await closed;
      // 76 is the shared supervisor's codexRestartExitCode after an orderly idle shutdown.
      if (!stopping && (code === 76 || code === 77 || code === 78)) {
        readyLabel =
          code === 78 ? 'storage-ready ' : code === 77 ? 'embedding-ready ' : 'codex-ready ';
        const disconnected = once(transport.httpServer, 'close');
        transport.close();
        transport = undefined;
        await disconnected;
        until = Date.now() + 12000;
        continue;
      }
      if (!stopping) throw new Error('runtime_exited_' + code);
    }
  } finally {
    stop();
    commands.close();
  }
}
