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
  requiresLogin = true,
  ownsManagementTarget = false,
) {
  const origin = 'http://hh-desktop.invalid';
  const accounts = desktopAccounts(connection, data, { requiresLogin, ownsManagementTarget });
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
