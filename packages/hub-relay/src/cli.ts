import { startHubRelayServer } from './server.js';
const { HH_HUB_RELAY_TOKEN: hostToken, HH_HUB_ADMIN_TOKEN: adminToken, HOST, PORT } = process.env;
if (!hostToken || !adminToken) throw new Error('Set HH_HUB_RELAY_TOKEN and HH_HUB_ADMIN_TOKEN');
const relay = await startHubRelayServer({
  hostToken,
  adminToken,
  host: HOST ?? '127.0.0.1',
  port: Number(PORT ?? 8787),
});
console.info('Hub listening at', relay.url);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void relay.close());
