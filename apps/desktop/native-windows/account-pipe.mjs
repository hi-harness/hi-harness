import { createServer } from 'node:http';
import { desktopAccounts } from '../dev/accounts.mjs';
import { desktopSyncProxy } from '../dev/sync-proxy.mjs';
import { once } from 'node:events';
// The package build bundles this entry and ws. Only the owning WPF process knows the
// pipe capability. The renderer never connects to this service or receives its cookies.
export function accountPipe(
  connection,
  data,
  key,
  { storageControlToken, ...accountOptions } = {},
) {
  const origin = 'http://hh-desktop.invalid';
  const accounts = desktopAccounts(connection, data, accountOptions);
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
  async function storageRequest(request, response) {
    if (!accountOptions.ownsManagementTarget || !storageControlToken || request.method !== 'POST') {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 64 * 1024) {
          response.writeHead(413, { connection: 'close' }).end();
          return;
        }
        chunks.push(chunk);
      }
      try {
        accounts.resolve(request);
      } catch (error) {
        response.writeHead(error.status === 409 ? 409 : 403).end();
        return;
      }
      const result = await fetch(new URL('/_hh/runtime/storage-instances', connection.url), {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + storageControlToken,
          'content-type': 'application/json',
        },
        body: Buffer.concat(chunks),
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      });
      const payload = await result.arrayBuffer();
      response.writeHead(result.status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      response.end(Buffer.from(payload));
    } catch {
      response.writeHead(503).end();
    }
  }
  const httpServer = createServer((request, response) => {
    if (!authorized(request)) {
      response.writeHead(403).end();
      return;
    }
    if (request.url === '/hh-host-storage/instances') {
      void storageRequest(request, response);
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

export function takePipeKey(pipe) {
  const key = process.env.HH_WINDOWS_PIPE_KEY;
  delete process.env.HH_WINDOWS_PIPE_KEY;
  if (!/^[a-f0-9]{64}$/.test(key ?? '') || !/^hh-[a-f0-9]{32}$/.test(pipe))
    throw new Error('invalid_desktop_owner');
  return key;
}
export async function listenAccountPipe(transport, pipe, label = 'ready ') {
  transport.httpServer.listen('\\\\.\\pipe\\' + pipe);
  await once(transport.httpServer, 'listening');
  process.stdout.write(label + transport.serviceId + '\n');
}
