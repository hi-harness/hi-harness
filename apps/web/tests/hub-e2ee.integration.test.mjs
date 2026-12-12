import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pair, connect, parseHubPairingUri } from '../src/hub-e2ee.ts';
import { ReplayWindow } from '../src/crypto.ts';
import { relay } from './relay.mjs';
const encode = (invite) => Buffer.from(JSON.stringify(invite)).toString('base64url');
test('native and hash invites, invalid origins, expiry and unexpected fields', async (t) => {
  const { invite } = await relay(t);
  for (const prefix of ['hhpair://v1?d=', 'https://example.org/sub/#/pair?d=', '#/pair?d=']) {
    assert.deepEqual(parseHubPairingUri(prefix + encode(invite)), invite);
  }
  for (const prefix of [
    'hhhub://v1?d=',
    'hhdirect://v1?d=',
    'http://app.example/#/pair?d=',
    'https://user@app.example/#/pair?d=',
    'https://example.org/sub/?d=conflict#/pair?d=',
    '#d=',
    '#pair=',
  ])
    assert.throws(() => parseHubPairingUri(prefix + encode(invite)));
  for (const extra of [
    { transport: undefined },
    { transport: 'direct-e2ee' },
    { expiresAt: undefined },
    { rid: 'runtime' },
    { directUrl: 'https://host.example' },
    { relayUrl: 'http://unsafe.example' },
    { expiresAt: new Date(0).toISOString() },
    { token: 'oops' },
    { pairCode: '' },
  ]) {
    assert.throws(() => parseHubPairingUri('#/pair?d=' + encode({ ...invite, ...extra })));
  }
  await assert.rejects(
    pair('#/pair?d=' + encode({ ...invite, hostId: '0'.repeat(24) })),
    /host_id_mismatch/,
  );
});
test('replay window allows bounded reordering only', () => {
  const w = new ReplayWindow();
  assert.deepEqual(
    [70, 7, 6, 7, 70, 0, 71].map((n) => w.accept(n)),
    [true, true, false, false, false, false, true],
  );
});
test(
  'local relay: registration, encrypted RPC, replay rejection and reconnected sync',
  { timeout: 8000 },
  async (t) => {
    const { invite, wire } = await relay(t);
    const host = await pair('#/pair?d=' + encode(invite));
    assert.equal(host.identity.signingKey.extractable, false);
    assert.ok(!JSON.stringify(host).includes(invite.pairCode));
    const hub = await connect(structuredClone(host));
    t.after(() => hub.close());
    const body = { text: 'private message', clientMessageId: crypto.randomUUID() };
    const path = '/v1/chat/messages';
    assert.deepEqual(await hub.request(path, body, 'agent123'), {
      method: 'POST',
      path,
      body,
      headers: { 'X-Agent-Id': 'agent123' },
    });
    await assert.rejects(hub.request('/replay'), /replay_detected/);
    const events = [];
    await new Promise((resolve) =>
      hub.subscribe(
        'agent123',
        (e) => {
          events.push(e);
          if (events.length === 2) resolve();
        },
        () => {},
      ),
    );
    assert.deepEqual(events, [
      { type: 'ready', agentId: 'agent123' },
      { type: 'ready', agentId: 'agent123' },
    ]);
    for (const value of [invite.pairCode, 'private message', path, 'agent123'])
      assert.ok(!wire.join('').includes(value));
  },
);
