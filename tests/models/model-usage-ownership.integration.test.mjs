import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../../packages/storage/dist/sqlite/index.js';
import { createModelUsageService } from '../../packages/model-usage/dist/index.js';
import {
  attachModelUsageSqlite,
  attachPromptCaptureSqlite,
} from '../../packages/model-usage/dist/sqlite.js';
import { startGateway } from '../../packages/gateway/dist/index.js';

const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
  principalId: 'a',
  requestId: 'r',
  traceId: 'r',
};
const date = new Date().toISOString().slice(0, 10);
const query = { startDate: date, endDate: date, utcOffsetMinutes: 0 };
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'hh-usage-integration-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const usage = createModelUsageService({
    store: attachModelUsageSqlite(storage),
    prompts: attachPromptCaptureSqlite(storage),
    onError: (e) => {
      throw e;
    },
  });
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, storage, usage };
}

test('authenticated configured Gateway routes model-usage, validates dates, isolates owners and denies writes', async (t) => {
  const f = await fixture(t);
  await f.usage.record(context, {
    id: 'record',
    source: 'user',
    scenario: 'main_chat',
    sessionId: 's',
    title: 'private',
    model: 'a',
    sequence: 1,
    usage: { inputTokens: 10, outputTokens: 2 },
  });
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      conversations: {},
      authenticate: async (token) => {
        if (token === 'a') return context;
        if (token === 'b') return { ...context, scope: { ...context.scope, accountId: 'b' } };
        throw Error('forbidden');
      },
      status: { protocolVersion: 1, persistence: 'sqlite', execution: 'unconfigured' },
      services: { modelUsage: f.usage, modelObservation: f.usage },
    },
  );
  t.after(() => gateway.close());
  const path = '/v1/model-usage?' + new URLSearchParams({ ...query, utcOffsetMinutes: '0' });
  const read = (token) =>
    fetch(gateway.url + path, { headers: { authorization: 'Bearer ' + token } });
  assert.equal((await read('invalid')).status, 401);
  assert.equal((await (await read('a')).json()).totals.totalTokens, 12);
  for (const [source, total] of [
    ['user', 12],
    ['background', null],
    ['unknown', null],
  ]) {
    const response = await fetch(gateway.url + path + '&source=' + source, {
      headers: { authorization: 'Bearer a' },
    });
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.query.source, source);
    assert.equal(report.totals.totalTokens, total);
  }
  assert.equal(
    (
      await fetch(gateway.url + path + '&source=invalid', {
        headers: { authorization: 'Bearer a' },
      })
    ).status,
    400,
  );
  assert.equal((await (await read('b')).json()).totals.calls, 0);
  const request = (path, token = 'a', body) =>
    fetch(gateway.url + '/v1/model-usage/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  assert.equal((await (await request('prompt-settings')).json()).enabled, false);
  await f.usage.capturePrompt(context, 'record', 'hh_input', () => {
    throw Error('capture must stay lazy while off');
  });
  assert.equal(
    (await (await request('prompt-settings', 'a', { enabled: true })).json()).enabled,
    true,
  );
  await f.usage.capturePrompt(context, 'record', 'hh_input', () => ({
    instruction: 'synthetic-only-local',
  }));
  const operationsQuery = { ...query, scenario: 'main_chat', sessionId: 's', stage: 'main_chat' };
  const { items } = await (await request('operations', 'a', operationsQuery)).json();
  assert.equal(items[0].usage.inputTokens, 10);
  assert.equal(items[0].prompts.length, 1);
  assert.doesNotMatch(JSON.stringify(items), /synthetic-only-local/);
  const itemPath = 'prompts/' + items[0].prompts[0].id;
  const prompt = await request(itemPath);
  assert.equal(prompt.headers.get('cache-control'), 'no-store');
  assert.equal((await prompt.json()).content.instruction, 'synthetic-only-local');
  assert.equal((await request(itemPath, 'b')).status, 404);
  assert.equal((await request(itemPath, 'invalid')).status, 401);
  assert.deepEqual((await (await request('operations', 'b', operationsQuery)).json()).items, []);

  assert.equal(
    (
      await fetch(gateway.url + '/v1/model-usage?startDate=bad', {
        headers: { authorization: 'Bearer a' },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await fetch(gateway.url + '/v1/model-usage', {
        method: 'POST',
        headers: { authorization: 'Bearer a' },
      })
    ).status,
    404,
  );
});
