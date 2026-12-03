import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { createGatewayClient } from '../../packages/client-sdk/dist/index.js';
import { createDebugExecution, debugContext } from '../../packages/conversations/dist/debug.js';

test('a registered user reopens the same main chat and its reply after service restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-chat-restart-'));
  const config = readConfig(
    {},
    {
      version: 1,
      logLevel: 'silent',
      startup: { deferEventQueueIndexes: true },
      gateway: { port: 0 },
      storage: { dataRoot: directory },
      agent: { config: { workspaceRoot: join(directory, 'agents') } },
    },
  );
  const start = () =>
    startRuntimeService(config, {
      context: debugContext,
      createExecution: ({ storage }) => createDebugExecution(storage, 0),
    });
  let service = await start();
  t.after(async () => {
    await service.stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const registration = await fetch(service.url + '/v1/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'reader@example.com',
      password: 'Synthetic-test-password-42',
    }),
  });
  assert.equal(registration.status, 200);
  const { token } = await registration.json();
  const connect = () => createGatewayClient({ baseUrl: service.url, token });
  const client = connect();
  const chat = await client.main();
  await client.send(chat.conversationId, 'remember this message', 'first-message');
  await t.waitFor(async () =>
    assert.ok((await client.snapshot()).turns.some((turn) => turn.state === 'succeeded')),
  );
  await service.stop();
  service = await start();
  const reopened = connect();
  assert.equal((await reopened.main()).conversationId, chat.conversationId);
  const history = await reopened.snapshot();
  assert.deepEqual(
    history.messages.map((m) => m.role),
    ['user', 'assistant'],
  );
  assert.equal(history.messages[0].text, 'remember this message');
  assert.match(history.messages[1].text, /remember this message/);
});
