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

test('GET and POST cancel harness install progress routes require canManage and forward to Runtime', async () => {
  let allowManage = false;
  let progressCalls = 0;
  let cancelCalls = 0;
  const services = {
    harnessInstallations: {
      canManage: async () => allowManage,
      status: async () => ({}),
      codexStatus: async () => ({}),
      configureCodex: async () => {},
      install: async () => ({ version: '0.2.2-rc.5' }),
      installProgress: (kind) => {
        progressCalls += 1;
        return { kind, state: 'running', stage: 'installing' };
      },
      cancelInstall: async (kind) => {
        cancelCalls += 1;
        return { kind, state: 'cancelled', stage: 'installing' };
      },
      connect: async () => ({ profileId: 'openclaw' }),
    },
  };
  const context = {
    principalId: 'user-1',
    scope: { tenantId: 'default', accountId: 'user-1', agentId: 'default' },
  };
  const progressUrl = new URL('http://127.0.0.1:4317/v1/harness-installations/dsh/install');
  const cancelUrl = new URL('http://127.0.0.1:4317/v1/harness-installations/dsh/install/cancel');

  for (const [method, url] of [
    ['GET', progressUrl],
    ['POST', cancelUrl],
  ]) {
    await assert.rejects(
      () =>
        routeRuntime(
          services,
          context,
          url,
          createReq(method, url.pathname),
          createRes(),
          async () => ({}),
        ),
      (err) => err instanceof ApplicationError && err.code === 'forbidden',
    );
  }
  assert.equal(progressCalls, 0);
  assert.equal(cancelCalls, 0);

  allowManage = true;
  const progressRes = createRes();
  assert.equal(
    await routeRuntime(
      services,
      context,
      progressUrl,
      createReq('GET', progressUrl.pathname),
      progressRes,
      async () => ({}),
    ),
    true,
  );
  assert.equal(progressRes.statusCode, 200);
  assert.deepEqual(JSON.parse(progressRes.body), {
    kind: 'dsh',
    state: 'running',
    stage: 'installing',
  });

  const cancelRes = createRes();
  assert.equal(
    await routeRuntime(
      services,
      context,
      cancelUrl,
      createReq('POST', cancelUrl.pathname),
      cancelRes,
      async () => ({}),
    ),
    true,
  );
  assert.equal(cancelRes.statusCode, 200);
  assert.deepEqual(JSON.parse(cancelRes.body), {
    kind: 'dsh',
    state: 'cancelled',
    stage: 'installing',
  });
  assert.equal(progressCalls, 1);
  assert.equal(cancelCalls, 1);
});
