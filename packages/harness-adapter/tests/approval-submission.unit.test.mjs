import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Execution } from '../dist/execution.js';

const request = {
  id: 'approval',
  source: 'native',
  scope: 'run',
  continuation: 'same-run',
  kind: 'resource',
  callId: 'call',
  details: {},
};
test('remote approval acknowledgement gates resolution; failure preserves the pending request', async () => {
  const execution = new Execution('run', 'session', 'native');
  let fail = true;
  const decision = execution.approve(request, async () => {
    if (fail) throw new Error('unconfirmed');
  });
  await assert.rejects(execution.respond(request.id, 'allow'), /unconfirmed/);
  fail = false;
  await execution.respond(request.id, 'deny');
  assert.equal(await decision, 'deny');
  assert.throws(() => execution.respond(request.id, 'allow'), /already answered/);
});
test('expiry during submission cannot resolve a withdrawn approval a second time', async () => {
  const execution = new Execution('run', 'session', 'native');
  let ack;
  const decision = execution.approve(
    request,
    () =>
      new Promise((resolve) => {
        ack = resolve;
      }),
  );
  const submitted = execution.respond(request.id, 'allow');
  execution.expireApproval(request.id);
  assert.equal(await decision, 'deny');
  ack();
  await submitted;
  assert.throws(() => execution.respond(request.id, 'allow'), /expired/);
});
test('resource approval cannot silently become session-wide command approval', async () => {
  const execution = new Execution('run', 'session', 'native');
  const decision = execution.approve(request);
  assert.throws(() => execution.respond(request.id, 'allow-session'), /only accept/);
  execution.respond(request.id, 'deny');
  await decision;
});
