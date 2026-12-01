import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { desktopAccounts } from '../dev/accounts.mjs';
import { desktopSyncProxy } from '../dev/sync-proxy.mjs';
import { waitForReady } from '../dev/windows-ready.mjs';

// The package build bundles this entry and ws. Only the owning WPF process knows the
// pipe capability. The renderer never connects to this service or receives its cookies.
export function accountPipe(connection, data, key) {
  const origin = 'http://hh-desktop.invalid';
  const accounts = desktopAccounts(connection, data, { requiresLogin: true });
  const sync = desktopSyncProxy(connection, accounts.resolve);
  const handle = accounts.handler(
    () => origin,
    () => sync.closeConnections(),
    true,
  );
  const authorized = (request) =>
    request.headers.host === 'hh-desktop.invalid' &&
    request.headers['x-hh-host'] === key &&
    request.url.startsWith('/') &&
    !request.url.startsWith('//');
  const httpServer = createServer((request, response) => {
    if (!authorized(request)) {
      response.writeHead(403).end();
      return;
    }
    void handle(request, response, () => response.writeHead(404).end());
  });
  sync.attach(httpServer, () => origin, authorized);
  return {
    httpServer,
    serviceId: accounts.serviceId,
    close() {
      accounts.deactivate();
      sync.closeBundle();
      httpServer.close();
      httpServer.closeAllConnections();
    },
  };
}

export async function runInstalledService(data, resources, pipe) {
  const key = process.env.HH_WINDOWS_PIPE_KEY;
  delete process.env.HH_WINDOWS_PIPE_KEY;
  if (!/^[a-f0-9]{64}$/.test(key ?? '') || !/^hh-[a-f0-9]{32}$/.test(pipe))
    throw new Error('invalid_desktop_owner');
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
        line === '{"kind":"apply_codex_cli","repair":true}' ||
        line === '{"kind":"apply_codex_cli","repair":false}')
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
        [join(resources, 'app/dist/desktop.js'), 'serve-worker', data, resources, nonce],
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
      const ready = await Promise.race([waitForReady(data, nonce, worker, worker.pid), closed]);
      if (typeof ready === 'number') {
        if (ready === 75 && Date.now() < until) {
          await delay(100);
          continue;
        }
        if (!stopping) throw new Error('runtime_exited_' + ready);
        return;
      }
      if (!stopping) {
        transport = accountPipe(ready, data, key);
        if (originalServiceId && originalServiceId !== transport.serviceId)
          throw new Error('runtime_workspace_changed');
        transport.httpServer.listen('\\\\.\\pipe\\' + pipe);
        await once(transport.httpServer, 'listening');
        process.stdout.write(readyLabel + transport.serviceId + '\n');
        originalServiceId = transport.serviceId;
      }
      const code = await closed;
      // 76 is the shared supervisor's codexRestartExitCode after an orderly idle shutdown.
      if (!stopping && (code === 76 || code === 77)) {
        readyLabel = code === 77 ? 'embedding-ready ' : 'codex-ready ';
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
