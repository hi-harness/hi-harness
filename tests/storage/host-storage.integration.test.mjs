import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { ApplicationError } from '../../packages/contracts/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';

const route = '/_hh/runtime/storage-instances';
const originalGrant = 'a'.repeat(64);
const restartedGrant = 'b'.repeat(64);
const list = { action: 'list' };
const switchPrimary = {
  action: 'requestPrimary',
  operationId: 'switch-primary',
  expectedRevision: 1,
  targetId: 'replica',
};

const snapshot = (primaryStorageId, configRevision, state) => ({
  primaryStorageId,
  configRevision,
  formats: [],
  instances: [],
  ...(state && { publication: { operationId: 'switch-primary', targetId: 'replica', state } }),
});

function post(gateway, command, token, overrides = {}) {
  const { path = route, method = 'POST', headers = {} } = overrides;
  const body = typeof command === 'string' ? command : JSON.stringify(command);
  return new Promise((resolve, reject) => {
    const call = request(
      gateway.nativeUrl + path,
      {
        method,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...(token && { Authorization: `Bearer ${token}` }),
          ...headers,
        },
      },
      (response) => {
        response.setEncoding('utf8');
        let text = '';
        response.on('data', (chunk) => (text += chunk));
        response.on('error', reject);
        response.on('end', () => {
          try {
            resolve({ status: response.statusCode, body: JSON.parse(text) });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    call.on('error', reject);
    call.end(body);
  });
}

async function fixture(t, execute, { token = originalGrant, publicUrl } = {}) {
  const authenticated = [];
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0, publicUrl },
    {
      conversations: {},
      status: { protocolVersion: 1, persistence: 'sqlite', execution: 'debug_echo' },
      authenticate: async (bearer) => {
        authenticated.push(bearer);
        return {
          principalId: 'desktop-account',
          scope: { tenantId: 'test', accountId: 'test', agentId: 'default' },
        };
      },
      ...(token && { hostStorage: { token, controller: { execute } } }),
    },
  );
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await gateway.close();
  };
  t.after(close);
  return { gateway, close, authenticated };
}

test('the installed storage route accepts only the local host capability and a strict command', async (t) => {
  const commands = [];
  const { gateway, authenticated } = await fixture(t, async (command) => {
    commands.push(command);
    return { snapshot: snapshot('legacy', 1) };
  });

  for (const reply of await Promise.all([
    post(gateway, list),
    post(gateway, list, 'desktop-account'),
    post(gateway, list, originalGrant, { headers: { Origin: gateway.url } }),
    post(gateway, list, originalGrant, { headers: { Origin: 'https://example.invalid' } }),
    post(gateway, list, originalGrant, { headers: { Host: 'untrusted.invalid' } }),
    post(gateway, list, originalGrant, { method: 'OPTIONS' }),
    post(gateway, list, originalGrant, { path: `${route}?action=list` }),
  ]))
    assert.deepEqual(reply, { status: 404, body: { error: 'not_found' } });

  for (const command of ['{', { ...switchPrimary, evidence: { caughtUp: true } }]) {
    assert.deepEqual(await post(gateway, command, originalGrant), {
      status: 400,
      body: { error: 'invalid_request' },
    });
  }
  assert.deepEqual(await post(gateway, ' '.repeat(64 * 1024 + 1), originalGrant), {
    status: 413,
    body: { error: 'too_large' },
  });
  assert.deepEqual(await post(gateway, list, originalGrant), {
    status: 200,
    body: { snapshot: snapshot('legacy', 1) },
  });
  assert.deepEqual(commands, [list]);
  assert.deepEqual(authenticated, []);
});

test('configured public and unsupervised Gateways do not mount the storage command route', async (t) => {
  const execute = async () => assert.fail('Unexpected storage controller call');
  for (const options of [{ token: '' }, { publicUrl: 'https://example.invalid' }]) {
    const { gateway } = await fixture(t, execute, options);
    assert.deepEqual(await post(gateway, list, originalGrant), {
      status: 404,
      body: { error: 'not_found' },
    });
  }
});

test('the host forwards storage initialization options and retries using the original operation', async (t) => {
  const operationId = 'initialize-sqlite';
  const create = {
    action: 'create',
    operationId,
    expectedRevision: 1,
    format: { type: 'standard', format: 'sqlite', formatVersion: 1 },
    config: {},
    copyMethod: 'physical',
    verifyData: true,
    makePrimary: false,
  };
  const retry = {
    action: 'retryCreate',
    operationId,
    expectedRevision: 2,
    targetId: 'standard-sqlite-1-002',
  };
  const commands = [];
  const result = {
    snapshot: snapshot('legacy', 2),
    restartRequired: true,
    storageStartupOperationId: operationId,
  };
  const { gateway } = await fixture(t, async (command) => {
    commands.push(command);
    return result;
  });

  for (const command of [
    { ...create, copyMethod: 'binary' },
    { ...create, verifyData: 'true' },
    { ...create, makePrimary: 1 },
    { ...retry, copyMethod: 'logical' },
  ])
    assert.deepEqual(await post(gateway, command, originalGrant), {
      status: 400,
      body: { error: 'invalid_request' },
    });
  for (const command of [create, retry])
    assert.deepEqual(await post(gateway, command, originalGrant), { status: 200, body: result });
  assert.deepEqual(commands, [create, retry]);
});

test('the host reads the authoritative primary again after an accepted restart', async (t) => {
  let pending;
  const before = await fixture(t, async (command) => {
    if (command.action === 'list')
      return { snapshot: snapshot('legacy', pending ? 2 : 1, pending) };
    if (command.expectedRevision !== 1)
      throw new ApplicationError('conflict', 'private backend diagnostics');
    assert.deepEqual(command, switchPrimary);
    pending = 'pending';
    return { snapshot: snapshot('legacy', 2, pending), restartRequired: true };
  });
  assert.deepEqual(
    await post(before.gateway, { ...switchPrimary, expectedRevision: 2 }, originalGrant),
    {
      status: 409,
      body: { error: 'conflict' },
    },
  );
  assert.deepEqual(await post(before.gateway, switchPrimary, originalGrant), {
    status: 200,
    body: { snapshot: snapshot('legacy', 2, 'pending'), restartRequired: true },
  });
  assert.deepEqual(await post(before.gateway, list, originalGrant), {
    status: 200,
    body: { snapshot: snapshot('legacy', 2, 'pending') },
  });
  await before.close();

  const after = await fixture(
    t,
    async (command) => {
      assert.deepEqual(command, list);
      return { snapshot: snapshot('replica', 3, 'committed') };
    },
    { token: restartedGrant },
  );
  assert.deepEqual(await post(after.gateway, list, originalGrant), {
    status: 404,
    body: { error: 'not_found' },
  });
  assert.deepEqual(await post(after.gateway, list, restartedGrant), {
    status: 200,
    body: { snapshot: snapshot('replica', 3, 'committed') },
  });
});
