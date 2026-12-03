import assert from 'node:assert/strict';
import { mkdtemp, cp, writeFile, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { cliFixture, cliName } from '../support/cli-fixture.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';

test('an authorized Feishu watch publishes a changed document for the selected account', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-feishu-e2e-'));
  const token = 'synthetic-local-account-token-for-feishu-test';
  let service;
  t.after(async () => {
    await service?.stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const script = join(directory, 'cli.mjs');
  const cliPath = join(directory, cliName('lark-cli'));
  await cp(new URL('../fixtures/feishu-cli.mjs', import.meta.url), script);
  await writeFile(
    cliPath,
    await cliFixture(`import(${JSON.stringify(pathToFileURL(script).href)})`),
    { mode: 0o700 },
  );
  const scenario = (state) => writeFile(join(directory, 'scenario.json'), JSON.stringify(state));
  await scenario({});
  await writeFile(join(directory, 'ingestion.json'), JSON.stringify({ feishu: { cliPath } }));
  const config = readConfig(
    {},
    {
      version: 1,
      gateway: { host: '127.0.0.1', port: 0 },
      accounts: [{ tenantId: 'test', accountId: 'reader', token }],
      storage: { dataRoot: join(directory, 'db') },
      ingestionConfigPath: join(directory, 'ingestion.json'),
      agent: { provider: 'local', config: { workspaceRoot: join(directory, 'agents') } },
      decision: { enabled: false },
    },
    { cwd: directory },
  );
  service = await startRuntimeService(config);
  const request = async (path, body, expected = 200, agentId) => {
    const res = await fetch(service.url + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        ...(agentId ? { 'x-agent-id': agentId } : {}),
      },
      body: JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, expected, JSON.stringify(result));
    return result;
  };
  const action = (name, agentId) => request('/v1/connections/feishu/' + name, {}, 200, agentId);
  const manager = (name, body = {}) =>
    request('/v1/plugins/feishu-settings/http/' + name, { connectionId: 'feishu', ...body });
  async function until(read, accept, timeout = 15_000) {
    const end = Date.now() + timeout;
    let last;
    do {
      last = await read();
      if (accept(last)) return last;
      await delay(100);
    } while (Date.now() < end);
    assert.fail('Timed out: ' + JSON.stringify(last));
  }
  for (const status of ['continue', 'ready']) {
    const { flow } = await action('start');
    await until(
      () => request('/v1/authorization/' + flow.flowId),
      (result) => result.status === status,
    );
  }
  await manager('watch/add', { url: 'https://example.feishu.cn/docx/Doc123', descendants: false });
  await action('sync');
  await scenario({ at: Date.now() });
  await action('sync');
  const record = await until(async () => {
    const page = await request('/v1/events?limit=50');
    return page.items.find(
      (item) =>
        item.received.event.client.app === 'feishu.docs' &&
        item.received.event.client.detail.event_type === 'revision',
    );
  }, Boolean);
  assert.match(JSON.stringify(record.received.event.body), /发布方案|截止周五/);
});
