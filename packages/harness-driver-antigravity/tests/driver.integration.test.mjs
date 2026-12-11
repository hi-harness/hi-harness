import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHarness, RunNotActiveError } from '@hh/harness-adapter';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/mock-acp.mjs');

function createScriptedHarness(overrides = {}) {
  // Pass mock script path as the first argument to node, avoiding injecting `acp` before the script.
  return createHarness('antigravity', {
    cwd: process.cwd(),
    command: process.execPath,
    commandArgs: [fixture, 'acp'],
    ...overrides,
  });
}

async function waitForEvent(handle, predicate) {
  for await (const event of handle.events()) {
    if (predicate(event)) return event;
  }
  throw new Error('Expected run event before stream ended');
}

test('Antigravity driver discovers version, models, runs turns with systemPrompt & model selection, and handles MCP tools', async (t) => {
  const harness = createScriptedHarness();
  t.after(() => harness.dispose());

  const info = await harness.describe();
  assert.equal(info.name, 'antigravity');
  assert.equal(info.availability, 'ready');
  assert.equal(info.version, '1.5.27');
  assert.equal(info.capabilities.steer, true);
  assert.equal(info.capabilities.currentRunSteer, true);

  const models = await harness.listModels();
  assert.equal(models.length, 2);
  assert.equal(models[0]?.id, 'gemini-4-neon-high');
  assert.equal(models[0]?.isDefault, true);

  harness.mount({
    id: 'test-ext',
    version: '1.0.0',
    systemPrompt: 'SYS_EXT',
    tools: [
      {
        name: 'echo_tool',
        description: 'Echo text',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        execute: async (input) => ({ echoed: input.text }),
      },
    ],
  });

  const session = await harness.createConversation({
    model: { id: 'claude-opus-5-5-high' },
    permission: 'auto',
    systemPrompt: 'SYS_SESSION',
  });

  const res1 = await harness.run(session.id, 'HELLO');
  assert.equal(res1.status, 'completed');
  assert.match(res1.text, /model=claude-opus-5-5-high/);
  assert.match(res1.text, /mode=auto/);
  assert.match(res1.text, /pps=1/);
  assert.match(res1.text, /SYS_EXT/);
  assert.match(res1.text, /SYS_SESSION/);

  const res2 = await harness.run(session.id, 'CALL_MCP');
  assert.equal(res2.status, 'completed');
  assert.equal(res2.text, 'MCP={"echoed":"hello-mcp"}');

  await harness.closeSession(session.id);
});

test('Antigravity driver routes ACP permission requests and supports cancellation & resume', async (t) => {
  const harness = createScriptedHarness();
  t.after(() => harness.dispose());

  const session = await harness.createConversation({ permission: 'ask' });

  const handle = harness.startRun(session.id, 'NEED_PERMISSION');
  const events = [];
  for await (const event of handle.events()) {
    events.push(event);
    if (event.type === 'approval.requested') {
      await harness.respondApproval(handle.id, event.request.id, 'allow');
    }
  }
  const res = await handle.result;
  assert.equal(res.status, 'completed');
  assert.equal(res.text, 'APPROVED');
  assert.ok(events.some((e) => e.type === 'approval.requested'));

  const cancelHandle = harness.startRun(session.id, 'HANG');
  await cancelHandle.accepted;
  await harness.interrupt(cancelHandle.id);
  const cancelled = await cancelHandle.result;
  assert.equal(cancelled.status, 'cancelled');

  // Re-open with a fresh harness instance via resumeSession
  await harness.closeSession(session.id);
  const harness2 = createScriptedHarness();
  t.after(() => harness2.dispose());
  const resumed = await harness2.resumeSession(session, { permission: 'ask' });
  const afterResume = await harness2.run(resumed.id, 'AFTER_RESUME');
  assert.equal(afterResume.status, 'completed');
  assert.match(afterResume.text, /msg=AFTER_RESUME/);
});

test('Antigravity driver quarantines session when cancellation times out', async (t) => {
  const harness = createScriptedHarness({ timeoutMs: 250 });
  t.after(() => harness.dispose());

  const session = await harness.createConversation();
  const receipt = { ...session };
  const handle = harness.startRun(session.id, 'STUCK_CANCEL');
  await handle.accepted;
  await harness.interrupt(handle.id);

  const cancelled = await handle.result;
  assert.equal(cancelled.status, 'cancelled');

  await assert.rejects(() => harness.run(session.id, 'AFTER_TIMEOUT'), /Native session not bound/);

  const harness2 = createScriptedHarness({ timeoutMs: 250 });
  t.after(() => harness2.dispose());
  const recovered = await harness2.resumeSession(receipt);
  const afterRecover = await harness2.run(recovered.id, 'RECOVERED');
  assert.equal(afterRecover.status, 'completed');
  assert.match(afterRecover.text, /msg=RECOVERED/);
});

test('Antigravity driver discovers models and switches via configOptions fallback', async (t) => {
  const harness = createScriptedHarness({
    env: { ...process.env, MOCK_ACP_CONFIG_ONLY: '1' },
  });
  t.after(() => harness.dispose());

  const models = await harness.listModels();
  assert.equal(models.length, 2);
  assert.equal(models[0]?.id, 'gemini-4-neon-high');
  assert.equal(models[0]?.isDefault, true);

  const session = await harness.createConversation({
    model: { id: 'claude-opus-5-5-high' },
  });
  const res = await harness.run(session.id, 'HELLO');
  assert.equal(res.status, 'completed');
  assert.match(res.text, /model=claude-opus-5-5-high/);

  await harness.closeSession(session.id);
});

test('Antigravity driver rejects HTTP MCP tools when peer does not advertise http capability', async (t) => {
  const harness = createScriptedHarness({
    env: { ...process.env, MOCK_ACP_NO_HTTP_MCP: '1' },
  });
  t.after(() => harness.dispose());
  harness.mount({
    id: 'test-http-check',
    version: '1.0.0',
    tools: [
      {
        name: 'ping',
        description: 'Ping',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => ({ ok: true }),
      },
    ],
  });

  await assert.rejects(() => harness.createConversation(), /does not advertise HTTP MCP support/);
});

test('Antigravity driver strictly maps allow_once, denial, unmatched approval cancellation, and stopReason failures', async (t) => {
  const harness = createScriptedHarness();
  t.after(() => harness.dispose());

  const session = await harness.createConversation({ permission: 'ask' });

  const allowHandle = harness.startRun(session.id, 'NEED_PERMISSION_ALWAYS_FIRST');
  for await (const event of allowHandle.events()) {
    if (event.type === 'approval.requested') {
      await harness.respondApproval(allowHandle.id, event.request.id, 'allow');
    }
  }
  const allowRes = await allowHandle.result;
  assert.equal(allowRes.status, 'completed');
  assert.equal(allowRes.text, 'OUTCOME=once');

  const denyHandle = harness.startRun(session.id, 'NEED_PERMISSION_ALWAYS_FIRST');
  for await (const event of denyHandle.events()) {
    if (event.type === 'approval.requested') {
      await harness.respondApproval(denyHandle.id, event.request.id, 'deny');
    }
  }
  const denyRes = await denyHandle.result;
  assert.equal(denyRes.status, 'completed');
  assert.equal(denyRes.text, 'OUTCOME=deny');

  const unmatchedHandle = harness.startRun(session.id, 'NEED_PERMISSION_UNMATCHED');
  for await (const event of unmatchedHandle.events()) {
    if (event.type === 'approval.requested') {
      await harness.respondApproval(unmatchedHandle.id, event.request.id, 'allow');
    }
  }
  const unmatchedRes = await unmatchedHandle.result;
  assert.equal(unmatchedRes.status, 'completed');
  assert.equal(unmatchedRes.text, 'OUTCOME=cancelled');

  const refusal = await harness.run(session.id, 'STOP_REFUSAL');
  assert.equal(refusal.status, 'failed');
  assert.equal(refusal.failureReason, 'model_request_rejected');

  const maxTokens = await harness.run(session.id, 'STOP_MAX_TOKENS');
  assert.equal(maxTokens.status, 'failed');
  assert.equal(maxTokens.failureReason, 'model_context_exceeded');

  await harness.closeSession(session.id);
});

test('Antigravity driver applies setSystemPrompt across turns while preserving native session ID', async (t) => {
  const harness = createScriptedHarness();
  t.after(() => harness.dispose());

  const session = await harness.createConversation({ systemPrompt: 'SYS_A' });
  const first = await harness.run(session.id, 'TURN_1');
  assert.equal(first.status, 'completed');
  assert.match(first.text, /sys=SYS_A/);

  const updated = await harness.setSessionSystemPrompt(session.id, 'SYS_B');
  assert.equal(updated.nativeId, session.nativeId);

  const second = await harness.run(session.id, 'TURN_2');
  assert.equal(second.status, 'completed');
  assert.match(second.text, /sys=SYS_B/);
  assert.doesNotMatch(second.text, /SYS_A/);

  await harness.closeSession(session.id);
});

test('Antigravity driver steers in-flight turns (including chained steers) within one observed run', async (t) => {
  const harness = createScriptedHarness();
  t.after(() => harness.dispose());

  const session = await harness.createConversation();
  const handle = harness.startRun(session.id, 'STEERABLE');
  await waitForEvent(handle, (e) => e.type === 'text.delta' && e.text.includes('P1_START'));

  const first = await harness.steer(handle.id, 'STEER_HOLD:FIRST');
  assert.deepEqual(first, { status: 'accepted' });

  const second = await harness.steer(handle.id, 'SECOND');
  assert.deepEqual(second, { status: 'accepted' });

  const result = await handle.result;
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'P1_START|STEERED:STEER_HOLD:FIRST|STEERED:SECOND');

  await assert.rejects(() => harness.steer(handle.id, 'LATE'), RunNotActiveError);
  await harness.closeSession(session.id);
});

test('Antigravity driver advertises steer only for supporting peers and rejects unsupported peers cleanly', async (t) => {
  for (const [label, env] of [
    ['non-antigravity ACP peer', { ...process.env, MOCK_ACP_NO_AGY_META: '1' }],
    ['pre-1.5 Antigravity peer', { ...process.env, MOCK_ACP_VERSION: '1.4.9' }],
    ['explicit steer=false metadata', { ...process.env, MOCK_ACP_STEER_META_FALSE: '1' }],
  ]) {
    await t.test(label, async (st) => {
      const harness = createScriptedHarness({ env });
      st.after(() => harness.dispose());

      const info = await harness.describe();
      assert.equal(info.availability, 'ready');
      assert.equal(info.capabilities.steer, false);
      assert.equal(info.capabilities.currentRunSteer, false);

      const session = await harness.createConversation();
      const handle = harness.startRun(session.id, 'HANG');
      await handle.accepted;

      const receipt = await harness.steer(handle.id, 'SHOULD_NOT_STEER');
      assert.equal(receipt.status, 'not_supported');
      assert.equal(receipt.disposition, 'next-turn');

      await harness.interrupt(handle.id);
      const result = await handle.result;
      assert.equal(result.status, 'cancelled');
    });
  }
});

test('Antigravity driver handles steer with cancellation and permission interactions', async (t) => {
  const harness = createScriptedHarness();
  t.after(() => harness.dispose());

  const session = await harness.createConversation({ permission: 'ask' });

  // 1. Steer rejected while client approval is pending; original run remains healthy.
  const permHandle = harness.startRun(session.id, 'NEED_PERMISSION');
  const approvalEvent = await waitForEvent(permHandle, (e) => e.type === 'approval.requested');
  const duringApproval = await harness.steer(permHandle.id, 'WHILE_WAITING_APPROVAL');
  assert.equal(duringApproval.status, 'not_supported');
  assert.equal(duringApproval.disposition, 'next-turn');
  assert.equal(duringApproval.reason, 'approval_pending');

  await harness.respondApproval(permHandle.id, approvalEvent.request.id, 'allow');
  const permResult = await permHandle.result;
  assert.equal(permResult.status, 'completed');
  assert.equal(permResult.text, 'APPROVED');

  // 2. Permission requested after steering still routes through the same observed run.
  const steeredPermHandle = harness.startRun(session.id, 'STEERABLE');
  await waitForEvent(
    steeredPermHandle,
    (e) => e.type === 'text.delta' && e.text.includes('P1_START'),
  );
  const steerToPerm = await harness.steer(steeredPermHandle.id, 'STEER_PERMISSION');
  assert.deepEqual(steerToPerm, { status: 'accepted' });
  const steeredApproval = await waitForEvent(
    steeredPermHandle,
    (e) => e.type === 'approval.requested',
  );
  await harness.respondApproval(steeredPermHandle.id, steeredApproval.request.id, 'allow');
  const steeredPermRes = await steeredPermHandle.result;
  assert.equal(steeredPermRes.status, 'completed');
  assert.equal(steeredPermRes.text, 'P1_START|STEER_PERM:allow');

  // 3. Peer-side RPC rejection (e.g. question pending) rolls back handoff and keeps P1 intact.
  const questionHandle = harness.startRun(session.id, 'STEERABLE_QUESTION');
  await waitForEvent(questionHandle, (e) => e.type === 'text.delta' && e.text.includes('P1_START'));
  const rejectedOnWire = await harness.steer(questionHandle.id, 'DURING_QUESTION');
  assert.equal(rejectedOnWire.status, 'not_supported');
  assert.equal(rejectedOnWire.disposition, 'next-turn');
  assert.equal(rejectedOnWire.reason, 'approval_pending');
  const questionRes = await questionHandle.result;
  assert.equal(questionRes.status, 'completed');
  assert.equal(questionRes.text, 'P1_START|P1_DONE');

  // 4. Interrupt after steer cancels the handed-off prompt cleanly.
  const cancelHandle = harness.startRun(session.id, 'STEERABLE');
  await waitForEvent(cancelHandle, (e) => e.type === 'text.delta' && e.text.includes('P1_START'));
  const accepted = await harness.steer(cancelHandle.id, 'STEER_HOLD:BEFORE_CANCEL');
  assert.deepEqual(accepted, { status: 'accepted' });
  await harness.interrupt(cancelHandle.id);
  const cancelled = await cancelHandle.result;
  assert.equal(cancelled.status, 'cancelled');

  await harness.closeSession(session.id);
});

test('Antigravity driver maps peer steer rejection to next-turn and keeps active prompt intact', async (t) => {
  const harness = createScriptedHarness({
    env: { ...process.env, MOCK_ACP_REJECT_STEER: '1' },
  });
  t.after(() => harness.dispose());

  const session = await harness.createConversation();
  const handle = harness.startRun(session.id, 'STEERABLE');
  await waitForEvent(handle, (e) => e.type === 'text.delta' && e.text.includes('P1_START'));

  const receipt = await harness.steer(handle.id, 'REJECTED_STEER');
  assert.equal(receipt.status, 'not_supported');
  assert.equal(receipt.disposition, 'next-turn');

  const result = await handle.result;
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'P1_START|P1_DONE');
  await harness.closeSession(session.id);
});

test('Antigravity driver reports unknown when transport drops or steer acknowledgement times out', async (t) => {
  await t.test('transport drop during steer', async (st) => {
    const harness = createScriptedHarness({
      env: { ...process.env, MOCK_ACP_DROP_ON_STEER: '1' },
    });
    st.after(() => harness.dispose());

    const session = await harness.createConversation();
    const handle = harness.startRun(session.id, 'STEERABLE');
    await waitForEvent(handle, (e) => e.type === 'text.delta' && e.text.includes('P1_START'));

    const receipt = await harness.steer(handle.id, 'CRASH_ON_STEER');
    assert.deepEqual(receipt, { status: 'unknown' });

    const result = await handle.result;
    assert.equal(result.status, 'unknown');
    assert.equal(result.failureReason, 'runtime_connection_lost');
  });

  await t.test('steer acknowledgement timeout leaves active run alive', async (st) => {
    const harness = createScriptedHarness({
      timeoutMs: 250,
      env: { ...process.env, MOCK_ACP_HANG_STEER: '1' },
    });
    st.after(() => harness.dispose());

    const session = await harness.createConversation();
    const handle = harness.startRun(session.id, 'STEERABLE');
    await waitForEvent(handle, (e) => e.type === 'text.delta' && e.text.includes('P1_START'));

    const receipt = await harness.steer(handle.id, 'UNACKED_STEER');
    assert.deepEqual(receipt, { status: 'unknown' });

    // The underlying session was not killed by the steer timeout, so interrupt still works.
    await harness.interrupt(handle.id);
    const result = await handle.result;
    assert.equal(result.status, 'cancelled');
  });
});
