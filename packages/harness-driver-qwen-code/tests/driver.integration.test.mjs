import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHarness } from '@hi-harness/harness-adapter';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/mock-acp.mjs');

function createScriptedHarness(overrides = {}) {
  return createHarness('qwen-code', {
    cwd: process.cwd(),
    command: process.execPath,
    commandArgs: [fixture, '--acp'],
    ...overrides,
  });
}

test('Qwen Code driver discovers models, runs turns with model and permission selection, and handles approvals & cancellation', async (t) => {
  const harness = createScriptedHarness();
  t.after(() => harness.dispose());

  const info = await harness.describe();
  assert.equal(info.name, 'qwen-code');
  assert.equal(info.availability, 'ready');
  assert.equal(info.version, '0.30.9');

  const models = await harness.listModels();
  assert.equal(models.length, 2);
  assert.equal(models[0]?.id, 'qwen3.8-max');
  assert.equal(models[0]?.isDefault, true);

  const session = await harness.createConversation({
    model: { id: 'qwen3.8-plus' },
    permission: 'auto',
    systemPrompt: 'SYS_SESSION',
  });

  const handle = harness.startRun(session.id, 'HELLO');
  const events = [];
  for await (const event of handle.events()) events.push(event);
  const res = await handle.result;
  assert.equal(res.status, 'completed');
  assert.match(res.text, /model=qwen3\.8-plus/);
  assert.match(res.text, /mode=auto-edit/);
  assert.match(res.text, /sys=yes/);
  assert.ok(events.some((e) => e.type === 'usage.updated' && e.usage.totalTokens === 15));

  const permHandle = harness.startRun(session.id, 'NEED_PERMISSION');
  const permEvents = [];
  for await (const event of permHandle.events()) {
    permEvents.push(event);
    if (event.type === 'approval.requested') {
      await harness.respondApproval(permHandle.id, event.request.id, 'allow');
    }
  }
  const permRes = await permHandle.result;
  assert.equal(permRes.status, 'completed');
  assert.equal(permRes.text, 'APPROVED');
  assert.ok(permEvents.some((e) => e.type === 'approval.requested'));

  const cancelHandle = harness.startRun(session.id, 'HANG');
  await cancelHandle.accepted;
  await harness.interrupt(cancelHandle.id);
  const cancelRes = await cancelHandle.result;
  assert.equal(cancelRes.status, 'cancelled');

  await harness.closeSession(session.id);
});

test('Qwen Code driver falls back to session config options for model selection', async (t) => {
  const harness = createScriptedHarness({
    env: { ...process.env, MOCK_ACP_NO_SET_MODEL: '1', MOCK_ACP_MODEL_CONFIG: 'supported' },
  });
  t.after(() => harness.dispose());

  const session = await harness.createConversation({
    model: { id: 'qwen3.8-plus' },
    permission: 'full',
  });
  const res = await harness.run(session.id, 'HI');
  assert.equal(res.status, 'completed');
  assert.match(res.text, /model=qwen3\.8-plus/);
  assert.match(res.text, /mode=yolo/);
  await harness.closeSession(session.id);
});

test('Qwen Code driver returns an empty model list when authentication is missing', async (t) => {
  const harness = createScriptedHarness({
    env: { ...process.env, MOCK_ACP_AUTH_ERROR: '1' },
  });
  t.after(() => harness.dispose());
  assert.deepEqual(await harness.listModels(), []);
});

test('qwen-code driver resumes a native session after a fresh driver instance', async (t) => {
  const harness = createScriptedHarness();
  t.after(() => harness.dispose());
  const session = await harness.createConversation({
    permission: 'ask',
    systemPrompt: 'SYS_SESSION',
  });
  assert.equal((await harness.run(session.id, 'FIRST')).status, 'completed');
  await harness.closeSession(session.id);

  const harness2 = createScriptedHarness();
  t.after(() => harness2.dispose());
  const resumed = await harness2.resumeSession(session, {
    permission: 'ask',
    systemPrompt: 'SYS_SESSION',
  });
  const res = await harness2.run(resumed.id, 'AFTER_RESUME');
  assert.equal(res.status, 'completed');
  assert.match(res.text, /echo=AFTER_RESUME/);
  await harness2.closeSession(resumed.id);
});
