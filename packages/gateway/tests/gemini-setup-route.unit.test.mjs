import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { ApplicationError } from '@hi-harness/contracts';
import { routeRuntime } from '../dist/runtime-routes.js';

function createReq(method, url) {
  const req = Readable.from([]);
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:4317' };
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

test('GET /v1/harness-installations/gemini/setup requires canManage permission', async () => {
  let setupCalls = 0;
  let allowManage = false;
  const services = {
    harnessInstallations: {
      canManage: async () => allowManage,
      status: async () => ({ entries: [] }),
      codexStatus: async () => ({}),
      configureCodex: async () => {},
      select: async () => {},
      install: async () => ({}),
      connect: async () => ({ profileId: 'openclaw' }),
      setupStatus: async (_kind, canManage) => {
        setupCalls += 1;
        return {
          kind: 'gemini',
          installed: true,
          providerConfigured: true,
          actionPending: false,
          modelReady: true,
          host: 'h',
          user: 'u',
          canManage,
          localRuntime: true,
        };
      },
    },
  };
  const context = {
    principalId: 'user-1',
    scope: { tenantId: 'default', accountId: 'user-1', agentId: 'default' },
  };
  const url = new URL('http://127.0.0.1:4317/v1/harness-installations/gemini/setup');

  await assert.rejects(
    () =>
      routeRuntime(
        services,
        context,
        url,
        createReq('GET', '/v1/harness-installations/gemini/setup'),
        createRes(),
        async () => ({}),
      ),
    (err) => err instanceof ApplicationError && err.code === 'forbidden',
  );
  assert.equal(setupCalls, 0);

  allowManage = true;
  const res = createRes();
  const handled = await routeRuntime(
    services,
    context,
    url,
    createReq('GET', '/v1/harness-installations/gemini/setup'),
    res,
    async () => ({}),
  );
  assert.equal(handled, true);
  assert.equal(setupCalls, 1);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).canManage, true);
});
