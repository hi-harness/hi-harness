import assert from 'node:assert/strict';
import test from 'node:test';
import { ChannelError } from '../../packages/contracts/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';

test('channel authorization failure remains distinct from Gateway authentication failure', async (t) => {
  const context = {
    principalId: 'alice',
    scope: { tenantId: 'tenant', accountId: 'alice', agentId: 'default' },
    requestId: 'test',
    traceId: 'test',
  };
  let attempts = 0;
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      authenticate: async (token) => {
        if (token !== 'valid-test-credential') throw new Error('rejected');
        return context;
      },
      channels: {
        connect: async (request, connectionId) => {
          assert.deepEqual(request.scope, context.scope);
          assert.equal(connectionId, 'gmail-local');
          attempts += 1;
          throw new ChannelError('unauthorized');
        },
      },
      events: {},
    },
  );
  t.after(() => gateway.close());
  const request = (token) =>
    fetch(`${gateway.url}/v1/connections/gmail-local/connect`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
  const channel = await request('valid-test-credential');
  assert.equal(channel.status, 401);
  assert.deepEqual(await channel.json(), { error: 'unauthorized' });
  assert.equal(attempts, 1);

  const authentication = await request('invalid-test-credential');
  assert.equal(authentication.status, 401);
  assert.deepEqual(await authentication.json(), { error: 'unauthenticated' });
  assert.equal(attempts, 1, 'Gateway authentication failure must not invoke the channel');
});
