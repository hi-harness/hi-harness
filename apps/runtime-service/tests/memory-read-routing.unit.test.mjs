import assert from 'node:assert/strict';
import test from 'node:test';
import { withMemoryRead } from '../dist/bootstrap/memory/memory-read.js';
const ctx = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
  principalId: 'a',
  requestId: 'r',
  traceId: 'r',
};
const call = (path) => ({
  name: 'memory_get',
  callId: 'c',
  runId: 'r',
  input: { path, from: 2, lines: 1 },
});
test('memory_get routes local and remote relative paths with current trusted identity', async () => {
  const remoteCalls = [],
    localCalls = [];
  const tools = withMemoryRead(
    {
      list: async () => [{ name: 'memory_get', description: 'old', inputSchema: {} }],
      invoke: async (c, i) => {
        remoteCalls.push([c, i]);
        return { callId: i.callId, isError: false, output: { text: 'remote' } };
      },
    },
    () => ({
      get: async (c, id) => {
        localCalls.push([c, id]);
        return { status: 'active', content: 'first\nsecond\nthird' };
      },
    }),
  );
  assert.equal((await tools.list(ctx, 'r')).filter((x) => x.name === 'memory_get').length, 1);
  const local = await tools.invoke(ctx, call('local/generated:one'));
  assert.equal(local.output.text, 'second');
  assert.equal(local.output.source, 'local');
  assert.deepEqual(localCalls[0], [ctx, 'generated:one']);
  assert.equal((await tools.invoke(ctx, call('remote/memory/topic.md'))).output.text, 'remote');
  assert.equal(remoteCalls[0][1].input.path, 'memory/topic.md');
  assert.equal(remoteCalls[0][0], ctx);
  assert.equal((await tools.invoke(ctx, call('local/../../secret'))).isError, true);
  assert.equal(localCalls.length, 1);
});
test('local lookup preserves not found and unavailable without attempting remote reads', async () => {
  const remote = {
    list: async () => [],
    invoke: async () => {
      throw Error('must not delegate');
    },
  };
  assert.equal(
    (await withMemoryRead(remote, () => undefined).invoke(ctx, call('local/id'))).isError,
    true,
  );
  assert.equal(
    (await withMemoryRead(remote, () => ({ get: async () => null })).invoke(ctx, call('local/id')))
      .output.status,
    'not_found',
  );
});
