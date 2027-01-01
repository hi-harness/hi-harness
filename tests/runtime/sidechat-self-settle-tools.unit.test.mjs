import assert from 'node:assert/strict';
import test from 'node:test';
import { createSidechatSelfSettleToolService } from '../../apps/runtime-service/dist/bootstrap/conversations/sidechat-self-settle-tools.js';

const owner = {
  scope: { tenantId: 'test', accountId: 'alice', agentId: 'pa' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};
const invocation = {
  name: 'settle_conversation',
  callId: 'settle',
  runId: 'worker-run',
  origin: { conversationId: 'worker', runId: 'worker-run', permission: 'auto' },
  input: {},
};

function fixture(overrides = {}) {
  const calls = [];
  const service = createSidechatSelfSettleToolService({
    mainConversation: async () => ({ conversationId: 'main' }),
    async selfSettle(context, input) {
      assert.deepEqual(context, owner);
      calls.push(input);
    },
    ...overrides,
  });
  return { service, calls };
}

test('settle records the requesting run of its own conversation', async () => {
  const { service, calls } = fixture();
  const result = await service.invoke(owner, invocation);
  assert.deepEqual(calls, [{ conversationId: 'worker', runId: 'worker-run' }]);
  assert.equal(result.callId, invocation.callId);
  assert.equal(result.isError, false);
  assert.deepEqual(result.output, { ok: true, conversationId: 'worker' });
});

test('settle rejects unverified origins without writing anything', async () => {
  const { service, calls } = fixture();
  for (const origin of [undefined, { ...invocation.origin, runId: 'other' }]) {
    await assert.rejects(service.invoke(owner, { ...invocation, origin }), { code: 'unavailable' });
  }
  await assert.rejects(service.invoke(owner, { ...invocation, origin: { runId: 'worker-run' } }), {
    code: 'unavailable',
  });
  assert.deepEqual(calls, []);
});

test('Main Chat cannot settle itself and unknown tools are rejected', async () => {
  const { service, calls } = fixture();
  await assert.rejects(
    service.invoke(owner, {
      ...invocation,
      origin: { conversationId: 'main', runId: 'worker-run', permission: 'auto' },
    }),
    { code: 'invalid_request' },
  );
  assert.deepEqual(calls, []);
  await assert.rejects(service.invoke(owner, { ...invocation, name: 'other' }), {
    code: 'not_found',
  });
});

test('the tool is listed with an RE2-compatible schema', async () => {
  const { service } = fixture();
  const [definition] = await service.list();
  assert.equal(definition.name, 'settle_conversation');
  assert.equal(definition.inputSchema.type, 'object');
  assert.equal(definition.inputSchema.pattern, undefined);
});
