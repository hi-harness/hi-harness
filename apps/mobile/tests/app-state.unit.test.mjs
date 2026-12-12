import assert from 'node:assert/strict';
import test from 'node:test';
import { MobileAppStateStore, conversationScopeKey } from '../dist/state/app-state.js';

const profileA = {
  profileId: 'prof-a',
  runtimeId: 'rt-1',
  hostName: 'Home Mac',
  endpoint: 'https://192.168.1.10:7443',
  trustMode: 'pin',
  tlsFingerprintSha256: 'abc123',
  accountId: 'acc-1',
  accountEmail: 'lin@example.com',
  deviceId: 'dev-1',
  lastAgentId: 'agent-hai',
};

test('MobileAppStateStore isolates stale responses by epoch and scopes drafts/cache per runtime+account+agent', () => {
  const store = new MobileAppStateStore();
  const first = store.activateScope(profileA, 'agent-hai');

  assert.equal(store.setConnectionStatus(first.epoch, 'connected'), true);
  store.setDraft('main', 'Draft for Hai');
  assert.equal(
    store.saveCachedConversation(first.epoch, {
      conversationId: 'main',
      updatedAt: '2026-12-11T10:00:00.000Z',
      title: 'Main chat',
      messageCount: 12,
    }),
    true,
  );

  // Switch assistant: epoch increments; old epoch writes are rejected and drafts/cache are isolated.
  const nextEpoch = store.switchAgent('agent-cheng');
  assert.notEqual(nextEpoch, first.epoch);
  assert.equal(store.setConnectionStatus(first.epoch, 'disconnected'), false);
  assert.equal(
    store.saveCachedConversation(first.epoch, {
      conversationId: 'main',
      updatedAt: '2026-12-11T10:01:00.000Z',
      title: 'Stale write',
      messageCount: 99,
    }),
    false,
  );
  assert.equal(store.getDraft('main'), '');
  assert.equal(store.getCachedConversation('main'), undefined);

  store.setDraft('main', 'Draft for Cheng');
  assert.equal(store.getDraft('main'), 'Draft for Cheng');

  // Switch back to Hai: original draft and cached conversation remain intact.
  store.switchAgent('agent-hai');
  assert.equal(store.getDraft('main'), 'Draft for Hai');
  assert.equal(store.getCachedConversation('main')?.messageCount, 12);
});

test('MobileAppStateStore preserves clientMessageId for manual retry and wipes account data on logout/revocation', () => {
  const store = new MobileAppStateStore();
  const { epoch, scope } = store.activateScope(profileA, 'agent-hai');

  store.setDraft('main', 'Unsent note');
  assert.equal(
    store.recordFailedSend(epoch, {
      clientMessageId: 'msg-stable-uuid-1',
      conversationId: 'main',
      text: 'Retry me',
      failedAt: '2026-12-11T10:05:00.000Z',
      errorMessage: 'Network timeout',
    }),
    true,
  );
  assert.equal(store.getFailedSends('main').length, 1);

  const retryItem = store.consumeRetryItem('main', 'msg-stable-uuid-1');
  assert.equal(retryItem?.clientMessageId, 'msg-stable-uuid-1');
  assert.equal(store.getFailedSends('main').length, 0);

  // Re-record a failed send, then sign out while keeping profile metadata for quick re-login.
  store.recordFailedSend(epoch, {
    clientMessageId: 'msg-stable-uuid-2',
    conversationId: 'main',
    text: 'Will be wiped',
    failedAt: '2026-12-11T10:06:00.000Z',
    errorMessage: 'Device revoked',
  });
  store.saveCachedConversation(epoch, {
    conversationId: 'main',
    updatedAt: '2026-12-11T10:06:00.000Z',
    title: 'Main chat',
    messageCount: 3,
  });

  store.clearAccountSession(profileA.runtimeId, profileA.accountId, {
    keepProfileForRelogin: true,
  });

  const snap = store.getSnapshot();
  assert.equal(snap.activeScope, null);
  assert.equal(snap.connectionStatus, 'disconnected');
  assert.equal(snap.profiles.length, 1);
  assert.equal(snap.drafts[conversationScopeKey(scope, 'main')], undefined);
  assert.equal(snap.cachedConversations[conversationScopeKey(scope, 'main')], undefined);
  assert.equal(snap.failedSends[conversationScopeKey(scope, 'main')], undefined);
});
