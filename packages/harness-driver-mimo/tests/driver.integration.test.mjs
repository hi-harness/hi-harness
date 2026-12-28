import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHarness } from '@hi-harness/harness-adapter';

const fixture = fileURLToPath(new URL('./fixtures/mock-acp.mjs', import.meta.url));
function setup(t, env = {}, args = []) {
  const h = createHarness('mimo', {
    cwd: process.cwd(),
    command: process.execPath,
    commandArgs: [fixture, ...args],
    env,
    timeoutMs: 5000,
  });
  t.after(() => h.dispose());
  return h;
}

test('MiMo keeps the native default, preserves attachments and switches only the selected session', async (t) => {
  const h = setup(t);
  assert.equal((await h.describe()).availability, 'ready');
  assert.equal((await h.listModels()).find((m) => m.isDefault).id, 'native/default');
  const a = await h.createConversation({ systemPrompt: 'instructions' });
  const b = await h.createConversation({ model: { id: 'native/other' } });
  const first = JSON.parse(
    (
      await h.run(a.id, 'hello', {
        inputBlocks: [
          { type: 'resource_link', uri: 'file:///spec.md', name: 'spec.md' },
          { type: 'image', mimeType: 'image/png', data: 'AQID' },
          { type: 'text', text: 'hello' },
        ],
      })
    ).text,
  );
  assert.deepEqual(first.types, ['text', 'resource_link', 'image', 'text']);
  assert.equal(first.model, 'native/default');
  assert.equal(JSON.parse((await h.run(b.id, 'side')).text).model, 'native/other');
  await h.setSessionModel(a.id, { id: 'native/other' });
  await assert.rejects(h.setSessionModel(a.id, { id: 'missing' }));
  const next = JSON.parse((await h.run(a.id, 'next')).text);
  assert.equal(next.model, 'native/other');
  assert.equal(next.sessionId, first.sessionId);
  assert.deepEqual(next.types, ['text']);
});

test('MiMo requires a compatible ACP handshake even for explicit commands', async (t) => {
  for (const flag of ['--empty-handshake', '--wrong-protocol', '--no-http', '--no-recovery']) {
    const harness = setup(t, {}, [flag]);
    assert.equal((await harness.describe()).availability, 'unavailable');
    await assert.rejects(harness.listModels(), /requires ACP/);
  }
});

test('MiMo refuses a different workspace and never exposes provider errors', async (t) => {
  const h = setup(t);
  await assert.rejects(
    h.createConversation({ cwd: dirname(process.cwd()) }),
    /trusted profile workspace/,
  );
  for (const args of [['--cwd=..'], ['--cwd', '..']])
    assert.throws(() => setup(t, {}, args), /trusted profile/);
  const unauth = setup(t, { MOCK_MIMO_AUTH: 'new' });
  assert.deepEqual(await unauth.listModels(), []);
  await assert.rejects(unauth.createConversation(), /mimo auth login/);
  const session = await h.createConversation();
  const result = await h.run(session.id, 'auth');
  assert.equal(result.failureReason, 'model_authorization_failed');
  assert.match(result.failureDetails, /mimo auth login/);
  assert.doesNotMatch(JSON.stringify(result), /private-provider-error/);
});

test('MiMo refreshes a nonempty provider catalog on the same driver', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mimo-catalog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const catalog = join(dir, 'provider');
  const log = join(dir, 'requests');
  const h = setup(t, { MOCK_MIMO_CATALOG: catalog, MOCK_MIMO_LOG: log });
  await writeFile(catalog, 'old/default');
  const current = async () => (await h.listModels()).find((m) => m.isDefault).id;
  assert.deepEqual(await Promise.all([current(), current()]), ['old/default', 'old/default']);
  await writeFile(catalog, 'new/default');
  assert.equal(await current(), 'new/default');
  assert.equal((await readFile(log, 'utf8')).split('session/new').length - 1, 2);
});

test('MiMo Ask forwards only the requests sent by native policy', async (t) => {
  const h = setup(t);
  const session = await h.createConversation({ permission: 'ask' });
  for (const [input, decision, expected] of [
    ['native-allow', undefined, 'fetched'],
    ['native-deny', undefined, 'blocked'],
    ['native', 'deny', 'reject'],
    ['native', 'allow', 'once'],
  ]) {
    const run = h.startRun(session.id, input);
    let approvals = 0;
    for await (const e of run.events()) {
      if (e.type !== 'approval.requested') continue;
      assert.equal(e.request.source, 'native');
      assert.ok(decision);
      approvals++;
      await h.respondApproval(run.id, e.request.id, decision);
    }
    assert.equal(approvals, decision ? 1 : 0);
    assert.equal((await run.result).text, expected);
  }
});

test('MiMo keeps HH tool authorization separate and stops a streaming turn', async (t) => {
  const h = setup(t);
  let count = 0;
  h.mount({
    id: 'counter',
    version: '1.0.0',
    tools: [
      {
        name: 'increment',
        description: 'Increment',
        inputSchema: { type: 'object' },
        execute: async () => ++count,
      },
    ],
  });
  const s = await h.createConversation({ permission: 'ask' });
  for (const [input, decision, expected] of [
    ['tool', 'deny', 'denied'],
    ['tool', 'allow', 'executed'],
  ]) {
    const run = h.startRun(s.id, input, { authorizeTool: async () => 'ask' });
    let approvals = 0;
    for await (const e of run.events())
      if (e.type === 'approval.requested') {
        approvals++;
        assert.equal(count, 0);
        assert.equal(e.request.source, input);
        await h.respondApproval(run.id, e.request.id, decision);
      }
    assert.equal(approvals, 1);
    assert.equal((await run.result).text, expected);
    assert.equal(count, decision === 'allow' ? 1 : 0);
  }
  assert.equal(
    (await h.run(s.id, 'tool-only', { authorizeTool: async () => 'allow' })).status,
    'completed',
  );
  assert.equal(
    (await h.run(s.id, 'tool-only', { authorizeTool: async () => 'deny' })).failureReason,
    'model_no_output',
  );
  assert.equal(count, 2);
  const run = h.startRun(s.id, 'wait');
  for await (const e of run.events()) if (e.type === 'text.delta') await h.interrupt(run.id);
  assert.equal((await run.result).status, 'cancelled');
  assert.equal((await h.run(s.id, 'again')).status, 'completed');
});

test('MiMo reloads a receipt after disconnection without replaying a prompt or accepting a different session', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mimo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { MOCK_MIMO_LOG: join(dir, 'requests') };
  const h = setup(t, env);
  const s = await h.createConversation();
  const receipt = structuredClone(s);
  const first = JSON.parse((await h.run(s.id, 'first')).text);
  const lost = await h.run(s.id, 'disconnect');
  assert.equal(lost.status, 'unknown');
  assert.equal(h.getSession(s.id).outcomeUnknown, true);
  await assert.rejects(async () => h.run(s.id, 'retry'), /reconciliation required/);
  await h.dispose();
  const other = setup(t, { MOCK_MIMO_MISMATCH: '1' });
  await assert.rejects(other.resumeSession(receipt), /different session/);
  const fresh = setup(t, env);
  const resumed = await fresh.resumeSession(receipt);
  const next = JSON.parse((await fresh.run(resumed.id, 'new')).text);
  assert.equal(next.sessionId, first.sessionId);
  const methods = (await readFile(env.MOCK_MIMO_LOG, 'utf8')).trim().split('\n');
  assert.equal(methods.filter((m) => m === 'session/prompt').length, 3);
  assert.ok(methods.includes('session/load'));
});

test('MiMo distinguishes silent turns from tool results, cancellation and explicit authorization errors without replay', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mimo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, 'requests');
  const h = setup(t, { MOCK_MIMO_LOG: log });
  const s = await h.createConversation();
  assert.equal((await h.run(s.id, 'native-only')).status, 'completed');
  for (const input of ['MIMO_EMPTY', 'MIMO_EMPTY_SPACE', 'MIMO_EMPTY_THOUGHT', 'failed-only']) {
    const result = await h.run(s.id, input);
    assert.equal(result.status, 'failed');
    assert.equal(result.failureReason, 'model_no_output');
    assert.equal(result.text.trim(), '');
  }
  assert.equal((await h.run(s.id, 'cancel-empty')).status, 'cancelled');
  const auth = await h.run(s.id, 'MIMO_401');
  assert.equal(auth.status, 'failed');
  assert.equal(auth.failureReason, 'model_authorization_failed');
  assert.match(auth.failureDetails, /mimo auth login/);
  assert.doesNotMatch(JSON.stringify(auth), /private-provider-error/);
  assert.equal((await h.run(s.id, 'again')).status, 'completed');
  const methods = (await readFile(log, 'utf8')).trim().split('\n');
  assert.equal(methods.filter((method) => method === 'session/prompt').length, 8);
});
