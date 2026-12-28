import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createFileSecretStore } from '../../packages/credentials/dist/index.js';
import { createRuntimeModelSettings } from '../../packages/runtime/dist/index.js';
import { harnessModelProtocols } from '../../packages/harness-adapter/dist/index.js';

const root = new URL('../../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');

function tableRows(markdown, heading) {
  const marker = '\n## ' + heading + '\n';
  const start = markdown.indexOf(marker);
  assert.notEqual(start, -1, 'Missing section: ' + heading);
  const section = markdown.slice(start + marker.length).split('\n## ')[0];
  const rows = section.split('\n').filter((line) => line.startsWith('|'));
  assert.ok(rows.length >= 3, 'Missing table: ' + heading);
  return rows.slice(2).map((line) =>
    line
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim()),
  );
}

function driverKinds(rows) {
  return new Map(
    rows.map(([label, , module]) => {
      const match = /^`packages\/harness-driver-([a-z-]+)`$/.exec(module);
      assert.ok(match, 'Unexpected reference module: ' + module);
      return [label, match[1]];
    }),
  );
}

test('the documented model capability matrix matches every bundled driver', async () => {
  const built = JSON.parse(await read('distributions/public/harness.build.json')).drivers;
  for (const [path, headings, yes, no, none] of [
    ['docs/reference/runtimes.md', ['Bundled drivers', 'Model capabilities'], 'Yes', 'No', 'None'],
    ['docs/zh/reference/runtimes.md', ['随包提供的驱动', '模型能力'], '是', '否', '无'],
  ]) {
    const markdown = await read(path);
    const kinds = driverKinds(tableRows(markdown, headings[0]));
    const capabilities = tableRows(markdown, headings[1]);
    assert.deepEqual([...kinds.values()].sort(), [...built].sort(), path + ' drivers');
    assert.deepEqual(
      capabilities.map(([label]) => label).sort(),
      [...kinds.keys()].sort(),
      path + ' matrix rows',
    );
    for (const [label, native, custom, account, protocolsCell] of capabilities) {
      const protocols = harnessModelProtocols(kinds.get(label));
      const expected = protocols.length
        ? protocols.map((protocol) => '`' + protocol + '`').join(', ')
        : none;
      assert.equal(protocolsCell, expected, path + ' ' + label + ' protocols');
      assert.equal(native, yes, path + ' ' + label + ' native models');
      assert.equal(custom, protocols.length ? yes : no, path + ' ' + label + ' custom endpoints');
      assert.equal(account, protocols.length ? yes : no, path + ' ' + label + ' account providers');
    }
  }
});

test('the model registry follows each harness protocol declaration and isolates provider failures', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-model-capabilities-'));
  const storage = await openSqliteStorage({ dataRoot: directory });
  const context = {
    scope: { tenantId: 'test', accountId: 'synthetic', agentId: 'pa' },
    principalId: 'synthetic',
    requestId: 'request',
    traceId: 'trace',
  };
  const calls = [];
  const settings = createRuntimeModelSettings({
    storage,
    secrets: createFileSecretStore(join(directory, 'auth', 'models.json')),
    assertUnused: async () => {},
    providers: [
      {
        id: 'healthy',
        name: 'Healthy provider',
        runtimes: {
          codex: ['responses'],
          pi: ['responses', 'chat-completions'],
          antigravity: ['responses'],
        },
        models: async (_context, protocol) => {
          calls.push(['healthy', protocol]);
          return [{ id: 'account-' + protocol, name: 'Account ' + protocol }];
        },
        forward: async () => {
          throw new Error('not used');
        },
      },
      {
        id: 'failing',
        name: 'Failing provider',
        runtimes: { codex: ['responses'], pi: ['responses'] },
        models: async () => {
          calls.push(['failing']);
          throw new Error('provider unavailable');
        },
        forward: async () => {
          throw new Error('not used');
        },
      },
    ],
  });
  t.after(async () => {
    await settings.close();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  for (const protocol of ['responses', 'chat-completions']) {
    await settings.api.save(context, {
      id: randomUUID(),
      expectedRevision: null,
      name: 'Custom ' + protocol,
      model: 'custom-' + protocol,
      protocol,
      baseUrl: 'https://models.example.invalid/v1',
      apiKey: 'synthetic-model-credential',
    });
  }
  const built = JSON.parse(await read('distributions/public/harness.build.json')).drivers;
  for (const kind of built) {
    const protocols = harnessModelProtocols(kind);
    calls.length = 0;
    const models = await settings.registry.list(context, { kind, protocols });
    assert.deepEqual(
      models
        .filter((model) => !model.accountProviderId)
        .map((model) => model.id)
        .sort(),
      protocols.map((protocol) => 'custom-' + protocol).sort(),
      kind + ' custom models',
    );
    const providerCalls = ['codex', 'pi'].includes(kind)
      ? [['healthy', 'responses'], ['failing']]
      : [];
    assert.deepEqual(calls, providerCalls, kind + ' provider lookup');
    assert.deepEqual(
      models.filter((model) => model.accountProviderId === 'healthy').map((model) => model.id),
      ['codex', 'pi'].includes(kind) ? ['account-responses'] : [],
      kind + ' account models',
    );
  }
  const [selection] = await settings.registry.list(context, {
    kind: 'codex',
    protocols: ['responses'],
  });
  await assert.rejects(
    settings.registry.resolve(
      context,
      { kind: 'antigravity', protocols: [] },
      selection,
      'conversation-1',
    ),
    (error) => error.code === 'invalid_request',
  );
});
