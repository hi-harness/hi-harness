import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { ApplicationError } from '@hi-harness/contracts';
import { routeRuntime } from '../dist/runtime-routes.js';
import { featureRouteTemplate } from '../dist/route-template.js';

function createReq(method, url) {
  const req = Readable.from([]);
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.2:8080', authorization: 'Bearer admin-token-1234567890' };
  return req;
}

function createRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(chunk = '') {
      this.body += String(chunk);
    },
  };
}

test('Codex device-auth and logout routes enforce canManage and dispatch correctly', async () => {
  let allowManage = false;
  let calls = [];
  const services = {
    harnessInstallations: {
      canManage: async () => allowManage,
      status: async () => ({}),
      codexStatus: async () => ({}),
      configureCodex: async () => {},
      install: async () => ({ version: '0.180.0' }),
      connect: async () => ({ profileId: 'openclaw' }),
      codexDeviceAuthStatus: async () => {
        calls.push('status');
        return { status: 'idle', loginStatus: 'signedOut' };
      },
      startCodexDeviceAuth: async () => {
        calls.push('start');
        return {
          status: 'pending',
          verificationUrl: 'https://auth.openai.com/codex/device',
          userCode: 'ABCD-12345',
        };
      },
      cancelCodexDeviceAuth: async () => {
        calls.push('cancel');
        return { status: 'cancelled' };
      },
      logoutCodex: async () => {
        calls.push('logout');
        return { ok: true, loginStatus: 'signedOut' };
      },
    },
  };
  const context = {
    principalId: 'admin',
    scope: { tenantId: 'default', accountId: 'admin', agentId: 'default' },
  };

  for (const [method, path] of [
    ['GET', '/v1/harness-installations/codex/device-auth'],
    ['POST', '/v1/harness-installations/codex/device-auth'],
    ['POST', '/v1/harness-installations/codex/device-auth/cancel'],
    ['POST', '/v1/harness-installations/codex/oauth'],
    ['POST', '/v1/harness-installations/codex/logout'],
  ]) {
    assert.equal(featureRouteTemplate(method, path), path);
    await assert.rejects(
      () =>
        routeRuntime(
          services,
          context,
          new URL('http://127.0.0.2:8080' + path),
          createReq(method, path),
          createRes(),
          async () => ({}),
        ),
      (err) => err instanceof ApplicationError && err.code === 'forbidden',
    );
  }
  assert.deepEqual(calls, []);

  allowManage = true;
  for (const [method, path, expectedKey, expectedValue] of [
    ['GET', '/v1/harness-installations/codex/device-auth', 'status', 'idle'],
    ['POST', '/v1/harness-installations/codex/device-auth', 'userCode', 'ABCD-12345'],
    ['POST', '/v1/harness-installations/codex/device-auth/cancel', 'status', 'cancelled'],
    ['POST', '/v1/harness-installations/codex/logout', 'loginStatus', 'signedOut'],
  ]) {
    const res = createRes();
    const handled = await routeRuntime(
      services,
      context,
      new URL('http://127.0.0.2:8080' + path),
      createReq(method, path),
      res,
      async () => ({}),
    );
    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body)[expectedKey], expectedValue);
  }
  assert.deepEqual(calls, ['status', 'start', 'cancel', 'logout']);
});

test('model probe checks host administrator authority before reading a secret or making a request', async () => {
  const path = '/v1/model-providers/test';
  let called = 0;
  const services = {
    models: {
      testResponses: async () => {
        called++;
        return { ok: true };
      },
    },
    harnessInstallations: { canManage: async () => false },
  };
  const call = () =>
    routeRuntime(
      services,
      { principalId: 'user' },
      new URL('http://localhost' + path),
      createReq('POST', path),
      createRes(),
      async () => {
        called++;
        return {};
      },
    );
  await assert.rejects(call(), { code: 'forbidden' });
  assert.equal(called, 0);
  services.harnessInstallations.canManage = async () => true;
  await call();
  assert.equal(called, 2);
});

test('OAuth ownership separates principals and credentials without passing the bearer to the CLI', async () => {
  for (const [path, handler] of [
    ['/v1/harness-installations/codex/oauth', 'codexOAuth'],
    ['/v1/harness-installations/antigravity/configure', 'antigravityLogin'],
  ]) {
    const owners = [];
    const service = {
      canManage: async () => true,
      configureGemini: async () => assert.fail('unexpected key change'),
      [handler]: async (_, owner) => {
        owners.push(owner);
        return { phase: 'cancelled' };
      },
    };
    for (const [principalId, credential] of [
      ['a', 'first'],
      ['a', 'first'],
      ['b', 'first'],
      ['a', 'second'],
    ]) {
      const req = createReq('POST', path);
      req.headers.authorization = 'Bearer ' + credential;
      await routeRuntime(
        { harnessInstallations: service },
        { principalId },
        new URL('http://localhost' + path),
        req,
        createRes(),
        async () => ({ action: 'start' }),
      );
    }
    assert.equal(owners.length, 4);
    assert.equal(owners[0], owners[1]);
    assert.equal(new Set(owners).size, 3);
    for (const owner of owners) assert.match(owner, /^[a-f0-9]{64}$/);
  }
});
