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
  req.headers = { host: '192.168.1.100:8080', authorization: 'Bearer admin-token-1234567890' };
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
    ['POST', '/v1/harness-installations/codex/logout'],
  ]) {
    assert.equal(featureRouteTemplate(method, path), path);
    await assert.rejects(
      () =>
        routeRuntime(
          services,
          context,
          new URL('http://192.168.1.100:8080' + path),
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
      new URL('http://192.168.1.100:8080' + path),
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
