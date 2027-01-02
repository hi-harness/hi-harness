import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { writePrivateTextFile } from '@hi-harness/fs';
import { runtimeOptions } from '../dist/supervisor.js';
import { channelPlugin } from '../dist/index.js';

async function stalledRefresh(t, { onFirstPage, status = 200, retryAfter, nextPage } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hh-composio-refresh-'));
  const context = { principalId: 'u', scope: { tenantId: 't', accountId: 'a', agentId: 'pa' } };
  const owner = createHash('sha256')
    .update(JSON.stringify(['t', 'a', 'u']))
    .digest('hex');
  const directory = join(root, 'channels', 'composio', owner);
  await writePrivateTextFile(
    join(directory, 'project.json'),
    JSON.stringify({ id: 'p', org: 'o', userKey: 'fixture' }),
  );
  await writePrivateTextFile(
    join(directory, 'accounts', 'test.json'),
    JSON.stringify({ project: 'p', account: 'ca_test' }),
  );

  const disconnected = Promise.withResolvers();
  const reading = Promise.withResolvers();
  const server = createServer((_request, response) => {
    response.on('close', disconnected.resolve);
    response.setHeader('Date', new Date(now).toUTCString());
    if (retryAfter !== undefined) response.setHeader('Retry-After', retryAfter);
    response.writeHead(status, { 'content-type': 'application/json' });
    response.write('{"items":[');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const send = globalThis.fetch;
  const cursors = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/@composio/core/latest') return Response.json({ version: '0.31.0' });
    assert.equal(url.origin, 'https://backend.composio.dev');
    if (url.pathname === '/api/v3.1/connected_accounts/ca_test')
      return Response.json({
        id: 'ca_test',
        status: 'ACTIVE',
        status_reason: null,
        toolkit: { slug: 'example' },
        auth_config: { id: 'ac', is_composio_managed: true, is_disabled: false },
        is_disabled: false,
        created_at: '2026-01-01',
        updated_at: '2026-01-01',
      });
    assert.equal(url.pathname, '/api/v3.1/trigger_instances/active');
    const headers = new Headers(options.headers);
    assert.equal(headers.get('x-user-api-key'), 'fixture');
    assert.equal(headers.get('x-project-id'), 'p');
    assert.equal(headers.get('x-org-id'), 'o');
    assert.equal(url.searchParams.get('connected_account_ids'), 'ca_test');
    assert.equal(url.searchParams.get('limit'), '50');
    cursors.push(url.searchParams.get('cursor'));
    if (cursors.length === 1) {
      onFirstPage?.();
      return Response.json({
        items: [
          {
            id: 'first',
            connected_account_id: 'ca_test',
            disabled_at: null,
            trigger_config: {},
            trigger_name: 'EXAMPLE_UPDATE',
            updated_at: '2026-01-01',
            type: 'webhook',
            fallback_reason: null,
            polling_interval: null,
          },
        ],
        next_cursor: 'more',
        total_pages: 2,
      });
    }
    if (cursors.length === 2) {
      const response = await send('http://127.0.0.1:' + server.address().port, options);
      reading.resolve(true);
      return response;
    }
    return nextPage?.() ?? Response.json({ items: [], total_pages: 0 });
  });
  const deployment = await channelPlugin.configure(
    {},
    {
      dataDirectory: root,
      [runtimeOptions]: { clock: { nowMono: () => Date.now(), nowWall: () => Date.now() } },
    },
  );
  const host = new AbortController();
  const failures = [];
  const adapter = await deployment.bind(context, 'example', 'test').plugin.create({
    signal: host.signal,
    reportSyncStatus: (status) => {
      if (status.state === 'failed') failures.push([status.state, status.phase]);
    },
  });
  t.after(async () => {
    host.abort();
    server.close();
    server.closeAllConnections();
    await adapter.stop();
    await deployment.close();
    await rm(root, { recursive: true, force: true });
  });
  const started = adapter.start();
  await started;
  const receivedHeaders = await reading.promise;
  assert.equal(receivedHeaders, true, 'Expected a second trigger page');
  await setImmediate();
  return { adapter, started, host, cursors, failures, disconnected: disconnected.promise };
}

for (const action of ['host abort', 'adapter stop']) {
  test(
    action + ' cancels a partial trigger response without reporting a failure',
    { timeout: 5000 },
    async (t) => {
      const { adapter, started, host, failures, disconnected } = await stalledRefresh(t);
      await Promise.all([
        action === 'host abort' ? host.abort() : adapter.stop(),
        started,
        disconnected,
      ]);
      assert.deepEqual(failures, []);
      assert.deepEqual(await adapter.settings(), { subscriptions: [], listener: 'idle' });
    },
  );
}

test(
  'a stalled trigger page fails the refresh and retries from the first page',
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    t.mock.method(AbortSignal, 'timeout', (ms) => {
      const deadline = new AbortController();
      setTimeout(() => deadline.abort(), ms).unref();
      return deadline.signal;
    });
    const { adapter, started, cursors, failures, disconnected } = await stalledRefresh(t, {
      onFirstPage: () => t.mock.timers.tick(20000),
    });
    t.mock.timers.tick(10000);
    await Promise.all([started, disconnected]);
    assert.deepEqual(failures, [['failed', 'active_refresh']]);
    assert.deepEqual(await adapter.settings(), { subscriptions: [], listener: 'unavailable' });
    assert.deepEqual(cursors, [null, 'more']);
    t.mock.timers.tick(14999);
    await setImmediate();
    assert.deepEqual(cursors, [null, 'more']);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.deepEqual(cursors, [null, 'more', null]);
    assert.deepEqual(await adapter.settings(), { subscriptions: [], listener: 'idle' });
  },
);

const now = Date.parse('2026-01-01T00:00:00Z');
for (const [status, retryAfter, delay] of [
  [503, undefined, 15000],
  [429, '20', 20000],
  [503, new Date(now + 35000).toUTCString(), 35000],
  [429, '3', 15000],
  [503, new Date(now - 10000).toUTCString(), 15000],
  [429, 'invalid', 15000],
  [429, '1.2', 15000],
  [500, '60', 15000],
  [429, '2592000', 2592000000],
]) {
  test(
    `a partial ${status} response with Retry-After ${retryAfter} closes and retries after ${delay} ms`,
    { timeout: 5000 },
    async (t) => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
      const { adapter, started, cursors, failures, disconnected } = await stalledRefresh(t, {
        status,
        retryAfter,
      });
      await Promise.all([started, disconnected]);
      assert.deepEqual(failures, [['failed', 'active_refresh']]);
      assert.deepEqual(await adapter.settings(), { subscriptions: [], listener: 'unavailable' });
      t.mock.timers.tick(delay - 1);
      await setImmediate();
      assert.deepEqual(cursors, [null, 'more']);
      t.mock.timers.tick(1);
      await setImmediate();
      assert.deepEqual(cursors, [null, 'more', null]);
      assert.equal((await adapter.settings()).listener, 'idle');
    },
  );
}

test(
  'overlapping preflight failures extend one pending retry without bypassing the delay',
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const hints = ['30', '20'];
    const { adapter, started, cursors, failures, disconnected } = await stalledRefresh(t, {
      status: 503,
      nextPage() {
        const hint = hints.shift();
        if (hint) return new Response(null, { status: 429, headers: { 'Retry-After': hint } });
      },
    });
    await Promise.all([started, disconnected]);
    const preflight = () =>
      assert.rejects(adapter.configure({ action: 'unsubscribe', id: 'first' }), {
        code: 'unavailable',
      });
    t.mock.timers.tick(2000);
    await Promise.all([preflight(), preflight()]);
    t.mock.timers.tick(13000);
    await setImmediate();
    await preflight();
    t.mock.timers.tick(16999);
    await setImmediate();
    assert.deepEqual(cursors, [null, 'more', null, null]);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.deepEqual(cursors, [null, 'more', null, null, null]);
    assert.equal((await adapter.settings()).listener, 'idle');
    assert.deepEqual(failures, [['failed', 'active_refresh']]);
  },
);

for (const action of ['host abort', 'adapter stop']) {
  test(action + ' cancels a delayed trigger retry', { timeout: 5000 }, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const { adapter, host, started, disconnected, cursors } = await stalledRefresh(t, {
      status: 429,
      retryAfter: '45',
    });
    await Promise.all([started, disconnected]);
    if (action === 'host abort') host.abort();
    else await adapter.stop();
    t.mock.timers.tick(60000);
    await setImmediate();
    assert.deepEqual(cursors, [null, 'more']);
  });
}
