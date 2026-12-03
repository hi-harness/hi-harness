import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { createGatewayClient } from '../../packages/client-sdk/dist/index.js';
import { createDebugExecution, debugContext } from '../../packages/conversations/dist/debug.js';

test('guest ownership moves once, only with the device credential and an empty email account', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-guest-transfer-'));
  const token = randomBytes(32).toString('base64url');
  const config = readConfig(
    {},
    {
      version: 1,
      logLevel: 'silent',
      gateway: { port: 0 },
      storage: { dataRoot: directory },
      accounts: [{ tenantId: 'desktop-test', accountId: 'local-user', token }],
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
  const chat = (token) => createGatewayClient({ baseUrl: service.url, token });
  async function auth(action, token, body) {
    const response = await fetch(service.url + '/v1/auth/' + action, {
      method: body ? 'POST' : 'GET',
      headers: {
        'content-type': 'application/json',
        ...(token && { authorization: 'Bearer ' + token }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status, ...(await response.json()) };
  }
  async function request(token, path, body) {
    const response = await fetch(service.url + '/v1/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      ...(body && { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  }
  const email = (username) => ({
    username: username + '@example.com',
    password: 'Synthetic-test-password-42',
  });
  const source = (await auth('providers', token)).transferGuest;
  assert.equal(source, 'local-user');
  assert.equal((await auth('providers')).transferGuest, undefined);
  const first = await chat(token).main();
  await chat(token).send(first.conversationId, 'guest history', 'guest-message');
  await t.waitFor(async () =>
    assert.ok((await chat(token).snapshot()).turns.some((r) => r.state === 'succeeded')),
  );
  assert.equal(
    (await auth('register', null, { ...email('owner'), transferGuest: source })).status,
    409,
  );
  const guestGoal = await request(token, 'goals', {
    title: 'Guest goal',
    description: 'Test transfer',
    rules: [],
  });
  await request(token, 'chat/memory/user', { text: 'Guest note' });
  const fileOwner = await auth('register', null, email('has-file'));
  await request(fileOwner.token, 'chat/memory/user', { text: 'Separate private note' });
  assert.equal(
    (await auth('login', token, { ...email('has-file'), transferGuest: source })).status,
    409,
  );
  assert.equal((await request(fileOwner.token, 'chat/memory/user')).text, 'Separate private note');
  const registered = await auth('register', null, email('empty'));
  assert.equal(registered.status, 200);
  const occupied = await auth('register', null, email('occupied'));
  const existing = await chat(occupied.token).main();
  await chat(occupied.token).send(existing.conversationId, 'keep this', 'occupied-message');
  await t.waitFor(async () =>
    assert.ok((await chat(occupied.token).snapshot()).turns.some((r) => r.state === 'succeeded')),
  );
  assert.equal(
    (await auth('login', token, { ...email('occupied'), transferGuest: source })).status,
    409,
  );
  assert.equal(
    (
      await auth('login', token, {
        ...email('empty'),
        password: 'incorrect-password',
        transferGuest: source,
      })
    ).status,
    401,
  );
  assert.equal((await chat(token).main()).conversationId, first.conversationId);
  const results = await Promise.all(
    ['owner', 'racer'].map((user) =>
      auth('register', token, { ...email(user), transferGuest: source }),
    ),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const winner = results.find((r) => r.status === 200);
  assert.equal((await chat(winner.token).main()).conversationId, first.conversationId);
  assert.equal((await chat(winner.token).snapshot()).messages[0].text, 'guest history');
  assert.equal((await request(winner.token, 'chat/memory/user')).text, 'Guest note');
  assert.ok(
    (await request(winner.token, 'goals')).items.some((goal) => goal.goalId === guestGoal.goalId),
  );
  assert.notEqual((await request(token, 'chat/memory/user')).text, 'Guest note');
  assert.ok(
    !(await request(token, 'goals')).items.some((goal) => goal.goalId === guestGoal.goalId),
  );
  const next = (await auth('providers', token)).transferGuest;
  assert.notEqual(next, source);
  const fresh = await chat(token).main();
  assert.notEqual(fresh.conversationId, first.conversationId);
  assert.equal((await chat(token).snapshot()).messages.length, 0);
  const linked = await auth('login', token, { ...email('empty'), transferGuest: next });
  assert.equal(linked.status, 200, JSON.stringify({ error: linked.error }));
  assert.equal((await chat(linked.token).main()).conversationId, fresh.conversationId);
  assert.equal((await auth('session', registered.token)).status, 401);
  await service.stop();
  // Changing server configuration must never revive the original guest token's old scope.
  config.accounts = [
    ...config.accounts,
    { tenantId: 'second', accountId: 'other', token: randomBytes(32).toString('base64url') },
  ];
  service = await start();
  const again = await auth('login', null, {
    username: winner.account.username,
    password: email('owner').password,
  });
  assert.equal((await chat(again.token).main()).conversationId, first.conversationId);
  assert.equal((await chat(token).snapshot()).messages.length, 0);
  assert.equal((await chat(occupied.token).snapshot()).messages[0].text, 'keep this');
});
