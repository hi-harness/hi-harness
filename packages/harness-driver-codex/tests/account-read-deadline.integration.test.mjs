import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexDriver } from '@hi-harness/harness-driver-codex';

test(
  'a Codex account lookup deadline keeps the saved API model',
  { timeout: 20_000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'hh-codex-account-deadline-'));
    const script = join(cwd, 'codex.mjs');
    await writeFile(
      script,
      `
import { createInterface } from 'node:readline';
function send(frame) { console.log(JSON.stringify(frame)); }
for await (const frame of createInterface({ input: process.stdin })) {
  const request = JSON.parse(frame);
  if (request.method === 'initialize') {
    send({ id: request.id, result: { userAgent: 'codex/0.1.0' } });
  } else if (request.method === 'model/list') {
    send({
      id: request.id,
      result: { data: [{ model: 'gpt-native', displayName: 'Native', isDefault: true }] },
    });
  }
}
`,
    );
    const driver = new CodexDriver({
      cwd,
      command: process.execPath,
      commandArgs: [script],
      customModels: [
        {
          id: 'local-model',
          provider: 'hh-local',
          name: 'Local API',
          protocol: 'responses',
          baseUrl: 'http://127.0.0.1:9',
        },
      ],
    });
    t.after(async () => {
      await driver.dispose();
      await rm(cwd, { recursive: true, force: true });
    });
    assert.deepEqual(await driver.listModels(), [
      { id: 'local-model', provider: 'hh-local', name: 'Local API', source: 'custom' },
    ]);
  },
);

test('Codex scopes context overrides and login reads to the selected provider', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-codex-isolation-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const script = join(cwd, 'codex.mjs');
  await writeFile(
    script,
    `
    import {createInterface} from 'node:readline';
    import {writeFileSync} from 'node:fs';
    writeFileSync('args',JSON.stringify(process.argv.slice(2)));
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method}=JSON.parse(line);
      if(method==='initialize') console.log(JSON.stringify({id,result:{userAgent:'codex/0.1.0'}}));
      if(method==='model/list') console.log(JSON.stringify({id,result:{data:[]}}));
    }
  `,
  );
  const model = {
    provider: 'hh-one',
    id: 'example',
    protocol: 'responses',
    baseUrl: 'https://example.invalid/v1',
    contextWindow: 8192,
  };
  for (const provider of [undefined, 'hh-one', 'hh-two']) {
    let reads = 0;
    const driver = new CodexDriver({
      cwd,
      command: process.execPath,
      commandArgs: [script],
      modelProvider: provider,
      customModels: [
        model,
        { ...model, provider: 'hh-two', contextWindow: undefined, maxInputTokens: 16384 },
      ],
      readChatgptLogin: async () => {
        reads++;
      },
    });
    try {
      await driver.listModels();
      await driver.shellConfiguration(cwd);
      assert.equal(reads, provider ? 0 : 2);
      const args = JSON.parse(await readFile(join(cwd, 'args'), 'utf8'));
      assert.deepEqual(
        args.filter((v) => v.startsWith('model_context_window=')),
        provider === 'hh-one' ? ['model_context_window=8192'] : [],
      );
    } finally {
      await driver.dispose();
    }
  }
});
