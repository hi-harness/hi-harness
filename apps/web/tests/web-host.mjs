import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import '../../../scripts/dev/distribution.mjs';
import { startHubRelayServer } from '../../hub/dist/index.js';
import { readConfig, startRuntimeService } from '../../runtime-service/dist/index.js';

export async function startWebHost(t, origin) {
  const dir = await mkdtemp(join(tmpdir(), 'hh-web-'));
  const token = randomBytes(32).toString('hex');
  const wire = [];
  const relay = await startHubRelayServer({
    host: '127.0.0.1',
    port: 0,
    onWireFrame: (_, text) => wire.push(text),
  });
  let service;
  const connections = [];
  t.after(async () => {
    for (const c of connections) c.close();
    await service?.stop();
    await relay.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  // Exercise production chat routes with a deterministic local executor.
  const runtimeConfigPath = join(dir, 'profiles.json');
  await writeFile(
    runtimeConfigPath,
    JSON.stringify({
      profiles: [
        {
          kind: 'claude-code',
          profileId: 'claude-code',
          cwd: dir,
          command: process.execPath,
          commandArgs: [
            fileURLToPath(
              new URL(
                '../../../packages/harness-driver-claude-code/tests/fixtures/mock-claude.mjs',
                import.meta.url,
              ),
            ),
          ],
        },
      ],
    }),
  );
  const config = readConfig(
    {},
    {
      version: 1,
      runtimeConfigPath,
      logLevel: 'silent',
      gateway: {
        port: 0,
        ...(origin && { allowedOrigins: [origin] }),
        hubAccess: {
          enabled: true,
          relayUrl: relay.url,
          relayToken: relay.hostToken,
          allowInsecureLoopbackHttp: true,
        },
      },
      storage: { dataRoot: dir },
      accounts: [{ tenantId: 'local', accountId: 'local-user', token }],
      agent: { config: { workspaceRoot: join(dir, 'agents') } },
    },
  );
  service = await startRuntimeService(config, { discoverLocalIps: () => [] });
  for (let i = 0; i < 200 && !service.hubAccess.getStatus().connected; i++) await delay(10);
  assert.ok(service.hubAccess.getStatus().connected);
  async function api(owner, path, body) {
    const result = await fetch(service.url + '/v1/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + owner,
        'x-hh-host-credential': token,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    assert.ok(result.ok, path + ' ' + result.status);
    return result.json();
  }
  const register = async (name) =>
    api(token, 'auth/register', {
      username: name + '@example.com',
      password: randomBytes(24).toString('hex'),
    });

  await api(token, 'direct-access/settings', { enabled: true, host: '127.0.0.1', port: 0 });
  return { api, register, dir, token, relay, wire, connections };
}
