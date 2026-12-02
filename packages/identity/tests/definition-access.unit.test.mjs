import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentDirectory } from '../dist/index.js';

const scope = { tenantId: 'team', accountId: 'alice', agentId: 'work' };
const context = { scope, principalId: 'alice', requestId: 'request', traceId: 'trace' };
// An existing account row is sufficient: reading an agent definition is read-only.
const storage = {
  accountTransaction: async (_context, read) =>
    read({
      get: async () => ({
        revision: 1,
        value: { agents: [{ accountId: 'alice', agentId: 'work', name: 'Work' }], creations: {} },
      }),
    }),
};

test('an agent outside account membership never reaches the definition provider', async () => {
  let calls = 0;
  const directory = createAgentDirectory(storage, {
    resolve() {
      calls++;
    },
  });
  await assert.rejects(
    directory.getDefinition({ ...context, scope: { ...scope, agentId: 'other' } }),
    { code: 'not_found' },
  );
  assert.equal(calls, 0);
});

test('a provider cannot change the trusted scope or return a workspace relative to the process', async () => {
  for (const definition of [
    { scope: { ...scope, accountId: 'other' }, name: 'Work', workspace: '/synthetic' },
    { scope, name: 'Work', workspace: 'relative' },
  ]) {
    const directory = createAgentDirectory(storage, { resolve: async () => definition });
    await assert.rejects(directory.getDefinition(context), { code: 'unavailable' });
  }
});
