import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { AsyncScopeGuard, MobileAppStateStore, hashPairUrl } from '../dist/state/app-state.js';

function makeProfile(runtimeId, accountId, agentId = 'agent-1') {
  return {
    profileId: `${runtimeId}:${accountId}`,
    runtimeId,
    hostName: `Host ${runtimeId}`,
    endpoint: `https://${runtimeId}.example.com:7443`,
    trustMode: 'pin',
    tlsFingerprintSha256: 'fp-' + runtimeId,
    accountId,
    accountEmail: `${accountId}@example.com`,
    deviceId: `dev-${accountId}`,
    lastAgentId: agentId,
  };
}

test('MobileAppStateStore enforces multi-runtime and multi-account isolation across switches and targeted wipes', () => {
  const store = new MobileAppStateStore();

  // Runtime A / Alice / agent-1
  const s1 = store.activateScope(makeProfile('rt-a', 'alice', 'agent-1'), 'agent-1');
  store.setDraft('main', 'Alice draft on rt-a agent-1');
  store.saveCachedConversation(s1.epoch, {
    conversationId: 'conv-a1',
    updatedAt: '2026-12-12T00:00:00.000Z',
    title: 'Main chat',
    messageCount: 5,
  });
  store.recordFailedSend(s1.epoch, {
    clientMessageId: 'msg-a1',
    conversationId: 'main',
    text: 'Retry me',
    failedAt: '2026-12-12T00:00:00.000Z',
    errorMessage: 'timeout',
  });

  // Switch agent on same runtime + account
  const s2Epoch = store.switchAgent('agent-2');
  assert.equal(store.getDraft('main'), '');
  assert.equal(store.getCachedConversation('conv-a1'), undefined);
  assert.equal(store.getFailedSends('main').length, 0);
  store.setDraft('main', 'Alice draft on rt-a agent-2');

  // Switch to Runtime B / Alice / agent-1
  const s3 = store.activateScope(makeProfile('rt-b', 'alice', 'agent-1'), 'agent-1');
  assert.equal(store.getDraft('main'), '');
  assert.equal(store.getCachedConversation('conv-a1'), undefined);
  assert.equal(
    store.saveCachedConversation(s2Epoch, {
      conversationId: 'conv-stale',
      updatedAt: '2026-12-12T00:01:00.000Z',
      title: 'Stale',
      messageCount: 1,
    }),
    false,
  );
  store.setDraft('main', 'Runtime B preserved draft');
  assert.ok(s3.epoch > s2Epoch);

  // Clear Runtime A / Alice: wipes both agents on Runtime A without affecting Runtime B
  store.clearAccountSession('rt-a', 'alice', { keepProfileForRelogin: true });
  assert.ok(store.isEpochCurrent(s3.epoch));

  store.activateScope(makeProfile('rt-a', 'alice', 'agent-1'), 'agent-1');
  assert.equal(store.getDraft('main'), '');
  assert.equal(store.getCachedConversation('conv-a1'), undefined);
  assert.equal(store.getFailedSends('main').length, 0);

  store.activateScope(makeProfile('rt-a', 'alice', 'agent-2'), 'agent-2');
  assert.equal(store.getDraft('main'), '');

  // Runtime B remains untouched
  store.activateScope(makeProfile('rt-b', 'alice', 'agent-1'), 'agent-1');
  assert.equal(store.getDraft('main'), 'Runtime B preserved draft');
});

test('Only a current authorization failure can expire an active account, even after re-login', () => {
  const store = new MobileAppStateStore();
  const alice = makeProfile('rt-a', 'alice');
  const bob = makeProfile('rt-b', 'bob');
  const first = store.activateScope(alice);
  store.setDraft('main', 'Alice draft');
  const second = store.activateScope(bob);
  store.setDraft('main', 'Bob draft');
  const expire = (profile, epoch) =>
    store.clearAccountSession(profile.runtimeId, profile.accountId, {
      expectedEpoch: epoch,
      keepProfileForRelogin: true,
    });
  assert.equal(expire(alice, first.epoch), false);
  assert.equal(expire(bob, first.epoch), false);
  assert.equal(expire(alice, second.epoch), false);
  assert.equal(store.getDraft('main'), 'Bob draft');

  const reconnected = store.activateScope(alice);
  assert.equal(expire(alice, first.epoch), false);
  assert.equal(store.getDraft('main'), 'Alice draft');
  assert.equal(expire(alice, reconnected.epoch), true);
  assert.equal(expire(alice, reconnected.epoch), false);
  assert.equal(store.getSnapshot().activeProfileId, null);
  store.activateScope(alice);
  assert.equal(store.getDraft('main'), '');
  store.activateScope(bob);
  assert.equal(store.getDraft('main'), 'Bob draft');
});

test('B4: MobileAppStateStore preserves attachmentIds, quote, and references across failed-send retry', () => {
  const store = new MobileAppStateStore();
  const { epoch } = store.activateScope(makeProfile('rt-a', 'alice', 'agent-1'), 'agent-1');

  const quote = { messageId: 'msg-0' };
  const references = [
    { id: 'ref-1', sourceId: 'codex', sourceLabel: 'Codex', title: 'Prior review thread' },
  ];
  const attachmentIds = ['00000000-0000-4000-8000-0000000000aa'];

  assert.equal(
    store.recordFailedSend(epoch, {
      clientMessageId: 'mob-retry-1',
      conversationId: 'conv-side-1',
      text: 'Please analyze attached spec',
      quote,
      quoteText: 'Previous summary snippet',
      references,
      attachmentIds,
      failedAt: '2026-12-12T00:00:00.000Z',
      errorMessage: 'Network offline',
    }),
    true,
  );

  // Also ensure legacy text-only failed sends remain supported
  assert.equal(
    store.recordFailedSend(epoch, {
      clientMessageId: 'mob-legacy-1',
      conversationId: 'conv-side-1',
      text: 'Text only message',
      failedAt: '2026-12-12T00:00:01.000Z',
      errorMessage: 'Timeout',
    }),
    true,
  );

  const retried = store.consumeRetryItem('conv-side-1', 'mob-retry-1');
  assert.ok(retried);
  assert.equal(retried.clientMessageId, 'mob-retry-1');
  assert.deepEqual(retried.quote, quote);
  assert.equal(retried.quoteText, 'Previous summary snippet');
  assert.deepEqual(retried.references, references);
  assert.deepEqual(retried.attachmentIds, attachmentIds);

  const legacy = store.consumeRetryItem('conv-side-1', 'mob-legacy-1');
  assert.ok(legacy);
  assert.equal(legacy.text, 'Text only message');
  assert.equal(legacy.attachmentIds, undefined);
});

test('B5: AsyncScopeGuard rejects delayed out-of-order responses across epoch and conversation switches', async () => {
  const guard = new AsyncScopeGuard();
  const applied = [];

  // Scope epoch 1, conversation A starts slow request
  guard.setEpoch(1);
  guard.beginTargetRequest();
  const seqA = guard.currentTargetRequest();
  let resolveA;
  const pendingA = new Promise((r) => {
    resolveA = r;
  }).then((payload) => {
    if (guard.isTargetRequestCurrent(1, seqA)) applied.push(payload);
  });

  // Same epoch 1, user switches rapidly to conversation B
  const seqB = guard.beginTargetRequest();
  let resolveB;
  const pendingB = new Promise((r) => {
    resolveB = r;
  }).then((payload) => {
    if (guard.isTargetRequestCurrent(1, seqB)) applied.push(payload);
  });

  // Conversation B resolves first, then stale conversation A resolves later
  resolveB('epoch1:convB');
  resolveA('epoch1:convA-stale');
  await Promise.all([pendingA, pendingB]);
  assert.deepEqual(applied, ['epoch1:convB']);

  // Now start an epoch 1 background workspace refresh, then switch to epoch 2 (agent/runtime switch)
  let resolveStaleEpoch;
  const pendingStaleEpoch = new Promise((r) => {
    resolveStaleEpoch = r;
  }).then((payload) => {
    if (guard.isEpochActive(1)) applied.push(payload);
  });

  guard.setEpoch(2);
  const seqC = guard.beginTargetRequest();
  assert.equal(guard.isTargetRequestCurrent(1, seqB), false);
  assert.equal(guard.isEpochActive(1), false);
  assert.equal(guard.isTargetRequestCurrent(2, seqC), true);

  resolveStaleEpoch('epoch1:workspace-stale');
  await pendingStaleEpoch;
  assert.deepEqual(applied, ['epoch1:convB']);
});

test('B11: hashPairUrl matches FIPS SHA-256 and never contains raw pairing secrets', () => {
  const pairUri =
    'hhpair://v1?d=eyJ0aWNrZXQiOiJzZWNyZXQtcGFpcmluZy10b2tlbi0xMjMiLCJob3N0IjoiMTkyLjE2OC4xLjEwIn0';
  const digest = hashPairUrl(pairUri);
  const expected = createHash('sha256').update(pairUri, 'utf8').digest('hex');

  assert.equal(digest, expected);
  assert.equal(digest.length, 64);
  assert.equal(digest.includes('hhpair'), false);
  assert.equal(digest.includes('secret'), false);
  assert.equal(hashPairUrl(pairUri), digest);
  assert.notEqual(hashPairUrl(pairUri + 'x'), digest);
});

test('Schedules append by cursor, preserve the goal filter and restart from page one on refresh', async () => {
  const { createChatClient } = await import('@hi-harness/client-sdk');
  const { loadSchedulePage } = await import('../dist/features/schedules/schedule-pages.js');
  const paths = [];
  const client = createChatClient({
    async request(path) {
      paths.push(path);
      if (paths.length === 1)
        return { items: [{ scheduleId: 'a' }, { scheduleId: 'b' }], nextCursor: '2.b' };
      if (paths.length === 2)
        return { items: [{ scheduleId: 'b', state: 'paused' }, { scheduleId: 'c' }] };
      return { items: [{ scheduleId: 'c' }] };
    },
  });
  const first = await loadSchedulePage(client, 'g1');
  const second = await loadSchedulePage(client, 'g1', first);
  assert.deepEqual(
    second.items.map((s) => s.scheduleId),
    ['a', 'b', 'c'],
  );
  assert.equal(second.items[1].state, 'paused');
  assert.equal(second.nextCursor, undefined);
  const refreshed = await loadSchedulePage(client, 'g1');
  assert.deepEqual(refreshed.items, [{ scheduleId: 'c' }]);
  await loadSchedulePage(client);
  assert.deepEqual(paths, [
    '/v1/schedules?limit=100&goalId=g1',
    '/v1/schedules?limit=100&cursor=2.b&goalId=g1',
    '/v1/schedules?limit=100&goalId=g1',
    '/v1/schedules?limit=100',
  ]);
  client.close();
});
