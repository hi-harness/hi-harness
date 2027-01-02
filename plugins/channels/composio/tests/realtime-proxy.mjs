import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createRealtimeListener } from '../dist/realtime.js';
import { headers, until } from './realtime-fixture.mjs';

const sockets = new Set();
let connected = false;
const proxy = createServer((socket) => {
  sockets.add(socket);
  socket.on('error', () => socket.destroy());
  socket.on('close', () => sockets.delete(socket));
  socket.once('data', (bytes) => {
    assert.match(bytes.toString(), /^CONNECT fixture\.invalid:443 HTTP\/1\.1/);
    assert.ok(!bytes.toString().includes('x-user-api-key'));
    connected = true;
  });
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const url = 'http://127.0.0.1:' + proxy.address().port;
for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'https_proxy', 'http_proxy'])
  process.env[name] = url;
process.env.no_proxy = process.env.NO_PROXY = '';
const listener = createRealtimeListener(
  {
    generation: 1,
    expectedProjectId: 'p',
    apiBaseUrl: 'https://fixture.invalid',
    headers,
    timeouts: { gracefulCloseMs: 100, credentialsTimeoutMs: 10000 },
  },
  { onFailure: assert.fail, onCancelStuck: assert.fail },
);
const rejected = assert.rejects(listener.ready, /closed/);
try {
  await until(() => connected, 'CONNECT');
  const result = await listener.close('stop');
  await rejected;
  await until(() => sockets.size === 0, 'proxy socket close');
  console.log({ connected, forced: result.forced, sockets: sockets.size });
} finally {
  await listener.close('stop');
  for (const socket of sockets) socket.destroy();
  proxy.close();
}
