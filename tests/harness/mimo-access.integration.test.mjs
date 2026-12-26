import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHarnessRuntime } from '@hi-harness/execution';
import { createRuntimeHost } from '../../apps/runtime-service/dist/harnesses.js';

const mock = fileURLToPath(
  new URL('../../packages/harness-driver-mimo/tests/fixtures/mock-acp.mjs', import.meta.url),
);

test('MiMo checks each caller on shared connections, bound sessions and pending catalog reads', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'mimo-access-'));
  const trace = join(cwd, 'requests');
  const owner = {
    scope: { tenantId: 'local', accountId: 'owner', agentId: 'default' },
    principalId: 'owner',
  };
  const delegated = { ...owner, delegationRef: 'delegation' };
  let authorized = true;
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  const host = createRuntimeHost({
    profiles: [
      {
        profileId: 'mimo',
        kind: 'mimo',
        hostId: 'local',
        driver: {
          kind: 'mimo',
          options: { cwd, command: process.execPath, commandArgs: [mock, '--trace', trace] },
        },
      },
    ],
    bindRuntime: createHarnessRuntime,
    systemPrompt: '',
    tools: { list: async () => [], invoke: async () => assert.fail('unexpected tool') },
    canUseHostCredentials: async (request) => authorized && !request.delegationRef,
    modelRegistry: {
      list: async (request) => {
        if (request.requestId === 'pending') {
          pending.resolve();
          await release.promise;
        }
        return [];
      },
    },
  });
  t.after(async () => {
    release.resolve();
    await host.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const [profile] = host.list(owner);
  const [adapter] = await Promise.all([
    host.acquire(owner, profile),
    assert.rejects(host.models(delegated, 'mimo'), { code: 'forbidden' }),
  ]);
  const input = {
    sessionBindingId: 'chat',
    purpose: 'sidechat',
    tools: [],
    context: { scope: owner.scope, owner: { kind: 'conversation', conversationId: 'chat' } },
  };
  const session = await adapter.createSession(input);
  const { runtimeSessionId } = session;
  const bound = host.boundSessionAdapter(delegated, 'mimo', runtimeSessionId);
  const before = await readFile(trace, 'utf8');
  const denied = { code: 'forbidden' };
  await assert.rejects(host.acquire(delegated, profile), denied);
  await assert.rejects(host.models(delegated, 'mimo'), denied);
  await assert.rejects(bound.send({ runtimeSessionId }), denied);
  await assert.rejects(
    host.runEventDispatch(delegated, {
      profileId: 'mimo',
      conversationId: 'chat',
      signal: new AbortController().signal,
      instruction: 'must never be sent',
    }),
    denied,
  );
  assert.equal(await readFile(trace, 'utf8'), before);

  const reading = host.models({ ...owner, requestId: 'pending' }, 'mimo');
  await Promise.race([pending.promise, reading.then(() => assert.fail('unexpected early result'))]);
  authorized = false;
  release.resolve();
  await assert.rejects(reading, denied);
  const after = await readFile(trace, 'utf8');
  await assert.rejects(adapter.createSession(input), denied);
  await assert.rejects(adapter.send({ runtimeSessionId }), denied);
  await assert.rejects(host.models(owner, 'mimo'), denied);
  assert.equal(await readFile(trace, 'utf8'), after);
  authorized = true;
  await adapter.closeSession(session);
  assert.equal((await host.models(owner, 'mimo')).find((m) => m.isDefault).id, 'native/default');
});
