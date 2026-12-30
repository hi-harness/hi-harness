import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import { DatabaseSync } from 'node:sqlite';
import { createChatClient, createDeviceClient } from '@hi-harness/client-sdk';
import { formatHubPairingUri } from '@hi-harness/secure-transport/client';
import { connectHostToHub } from '../../../packages/secure-transport/dist/index.js';
import { startHubRelayServer } from '../../../apps/hub/dist/index.js';
import { createTestHost } from '../../../tests/support/transport-fixture.mjs';
import { directChannel } from '../../../tests/support/direct-channel.mjs';
import {
  createMobileEncryptedTransport,
  pairEncryptedMobileDevice,
} from '../dist/transport/encrypted-core.js';
import { MobileAppStateStore } from '../dist/state/app-state.js';
import { installTestStorage, localTls } from './connection-fixtures.mjs';

test(
  'Direct and Hub grants in either order share only the verified account and its main chat',
  { timeout: 30000 },
  async (t) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    installTestStorage(t, db);
    const {
      listSavedLogins,
      listSavedProfiles,
      bindEncryptedProfile,
      loginId,
      getActiveSavedProfile,
    } = await import('../dist/storage/profiles.js');
    const { commitLogin, clearLogin, loadCredential, alternativeLogin, retryIdentityCleanup } =
      await import('../dist/storage/logins.js');
    const app = new MobileAppStateStore();
    const tls = localTls(t);
    const pin = createHash('sha256')
      .update(new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' }))
      .digest('base64url');
    const relay = await startHubRelayServer({ host: '127.0.0.1', port: 0, tls });
    const accounts = new Map();
    const host = await createTestHost({
      async dispatchRpc({ deviceId, path }) {
        const { runtimeId, accountId } = accounts.get(deviceId);
        if (path === '/v1/auth/session')
          return {
            runtimeId,
            account: { accountId },
            device: { deviceId },
            encryptedRoutes: [
              { transport: 'hub', relayUrl: relay.url },
              { transport: 'direct-e2ee', directUrl, tlsFingerprintSha256: pin },
            ],
          };
        assert.equal(path, '/v1/chat/conversations/main');
        return { conversationId: [runtimeId, accountId, 'main'].join('/') };
      },
      openUpstreamSync: assert.fail,
    });
    const direct = createServer(tls, async (req, res) => {
      assert.equal(req.url, '/v1/e2ee/rpc');
      const body = [];
      for await (const data of req) body.push(data);
      const result = await host.handleRpcEnvelope(JSON.parse(Buffer.concat(body)));
      res.writeHead(result.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result.body));
    });
    await new Promise((resolve) => direct.listen(0, '127.0.0.1', resolve));
    const directUrl = 'https://127.0.0.1:' + direct.address().port;
    const ready = Promise.withResolvers();
    const agent = connectHostToHub({
      secureHost: host,
      relayUrl: relay.url,
      relayAuthToken: relay.hostToken,
      onState(s) {
        if (s === 'connected') ready.resolve();
      },
      onError(error) {
        if (error) ready.reject(error);
      },
    });
    t.after(async () => {
      agent.close();
      host.closeAll();
      direct.close();
      await relay.close();
    });
    await ready.promise;
    // Simulate a stale saved origin while both advertised alternatives are healthy.
    const unavailable = createServer(tls, (req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unavailable' }));
    });
    await new Promise((resolve) => unavailable.listen(0, '127.0.0.1', resolve));
    t.after(() => unavailable.close());
    const staleUrl = 'https://127.0.0.1:' + unavailable.address().port;
    async function connect(profile, identity) {
      const transport = await createMobileEncryptedTransport(
        {
          ...(profile.transportKind === 'hub'
            ? { relayUrl: profile.endpoint }
            : { directUrl: profile.endpoint, tlsFingerprintSha256: profile.tlsFingerprintSha256 }),
          deviceIdentity: identity,
          hostId: profile.hostId,
          hostSignPublic: profile.hostSignPublic,
          directChannel,
          encryptedRoutes: profile.encryptedRoutes,
          agentId: 'a',
        },
        {},
      );
      try {
        assert.equal(transport.transportKind, profile.transportKind);
        const session = await createDeviceClient(transport).session();
        const bound = { ...bindEncryptedProfile(profile, session), isActive: true };
        assert.equal(await commitLogin(bound, identity, () => true, !!profile.keyId), true);
        app.activateScope({ ...bound, lastAgentId: 'a' });
        const main = await createChatClient(transport).mainConversation();
        assert.equal(main.conversationId, [bound.runtimeId, bound.accountId, 'main'].join('/'));
        return bound;
      } finally {
        transport.close();
      }
    }
    async function scan(runtimeId, accountId, method) {
      const invite = host.createPairInvite({
        hostName: 'Home Mac',
        ...(method === 'hub' ? { relayUrl: relay.url } : { directUrl, tlsFingerprintSha256: pin }),
      });
      const paired = await pairEncryptedMobileDevice(formatHubPairingUri(invite), {
        directChannel,
      });
      accounts.set(paired.deviceId, { runtimeId, accountId });
      return connect(
        {
          profileId: '',
          runtimeId: '',
          accountId: '',
          hostId: invite.hostId,
          hostSignPublic: invite.hostSignPublic,
          hostDhPublic: invite.hostDhPublic,
          transportKind: method,
          endpoint: paired.baseUrl,
          hostName: invite.hostName,
          deviceId: paired.deviceId,
          deviceName: 'Phone',
          ...(method === 'hub' ? {} : { tlsFingerprintSha256: pin }),
          accountEmail: 'same@example.test',
          accountName: 'Example',
          isActive: true,
          lastConnectedAt: new Date().toISOString(),
        },
        paired.deviceIdentity,
      );
    }
    for (const [account, first, second] of [
      ['alice', 'hub', 'direct-e2ee'],
      ['bob', 'direct-e2ee', 'hub'],
    ]) {
      const a = await scan('home', account, first);
      const methods = () => listSavedLogins().filter((p) => p.profileId === a.profileId);
      assert.equal(methods().length, 1, 'fallback addresses do not enroll another grant');
      assert.equal(app.getDraft('main'), '');
      app.setDraft('main', account);
      const b = await scan('home', account, second);
      assert.equal(a.profileId, b.profileId);
      assert.notEqual(a.keyId, b.keyId);
      assert.equal(app.getDraft('main'), account);
      assert.equal(methods().length, 2);
      assert.equal(listSavedProfiles().filter((p) => p.profileId === a.profileId).length, 1);
      for (const choice of [a, b, a]) {
        const saved = methods().find((p) => loginId(p) === loginId(choice));
        const key = await loadCredential(saved);
        assert.equal(key.id, choice.keyId);
        await connect(saved, key);
        assert.equal(loginId(getActiveSavedProfile()), loginId(choice));
        assert.equal(app.getDraft('main'), account);
      }
      const selected = methods().find((p) => loginId(p) === loginId(a));
      const key = await loadCredential(selected);
      assert.equal(selected.encryptedRoutes.length, 2);
      await assert.rejects(connect({ ...selected, endpoint: staleUrl }, key), { status: 503 });
      assert.equal(loginId(getActiveSavedProfile()), loginId(a));
      const alternative = await alternativeLogin(selected, listSavedLogins());
      assert.equal(loginId(alternative), loginId(b));
      assert.notEqual(alternative.deviceId, selected.deviceId);
      await connect(alternative, await loadCredential(alternative));
      assert.equal(loginId(getActiveSavedProfile()), loginId(b));
      assert.equal(app.getDraft('main'), account);

      const before = globalThis.mobileTestKeys.size;
      const cancelled = { ...b, keyId: 'cancelled' };
      let checks = 0;
      assert.equal(
        await commitLogin(cancelled, { id: 'cancelled' }, () => ++checks < 3, false),
        false,
      );
      assert.equal(await loadCredential(cancelled), null);
      assert.equal((await loadCredential(b)).id, b.keyId);
      assert.equal(globalThis.mobileTestKeys.size, before);
      db.prepare('INSERT INTO scoped_drafts VALUES(?,?,?,?)').run(
        'home::' + account + '::a',
        'main',
        account,
        'now',
      );
      const keys = globalThis.mobileTestKeys;
      if (account === 'alice') {
        keys.delete = () => {
          throw new Error('SecureStore unavailable after commit');
        };
      }
      const replacement = await scan('home', account, second);
      assert.equal((await loadCredential(replacement)).id, replacement.keyId);
      assert.equal(getActiveSavedProfile().keyId, replacement.keyId);
      if (account === 'alice') {
        // The committed login already reached main chat. A failed delete must
        // survive a restart, without losing the other method or its draft.
        assert.equal((await loadCredential(b)).id, b.keyId);
        assert.equal((await loadCredential(a)).id, a.keyId);
        assert.equal(app.getDraft('main'), account);
        assert.equal(db.prepare('SELECT count(*) AS n FROM retired_device_identities').get().n, 1);
        delete keys.delete;
        await retryIdentityCleanup();
        assert.equal(db.prepare('SELECT count(*) AS n FROM retired_device_identities').get().n, 0);
        await connect(getActiveSavedProfile(), await loadCredential(replacement));
      }
      assert.equal(globalThis.mobileTestKeys.size, before);
      assert.equal(await loadCredential(b), null);
      assert.equal((await loadCredential(a)).id, a.keyId);
      await clearLogin(a, app, true);
      assert.equal(await loadCredential(a), null);
      assert.equal(await alternativeLogin(replacement, listSavedLogins()), null);
      assert.equal(methods().length, 1);
      assert.equal(
        db
          .prepare('SELECT draft_text FROM scoped_drafts WHERE scope_key=?')
          .get('home::' + account + '::a').draft_text,
        account,
      );
      assert.equal((await loadCredential(replacement)).id, replacement.keyId);
      assert.equal(app.getDraft('main'), account);
    }
    const other = await scan('office', 'alice', 'hub');
    assert.equal(app.getDraft('main'), '');
    assert.equal(listSavedProfiles().length, 3);
    assert.equal(await alternativeLogin(other, listSavedLogins()), null);
    const officeDirect = await scan('office', 'alice', 'direct-e2ee');
    assert.equal(
      (await alternativeLogin(officeDirect, listSavedLogins())).deviceId,
      other.deviceId,
    );
    await clearLogin(other, app, false);
    assert.equal(await loadCredential(other), null);
    assert.equal(await alternativeLogin(officeDirect, listSavedLogins()), null);
    await clearLogin(officeDirect, app, true);
    assert.equal(listSavedProfiles().length, 3);
    await clearLogin(other, app, true);
    assert.equal(listSavedProfiles().length, 2);
    for (const p of listSavedLogins()) {
      await connect(p, await loadCredential(p));
      assert.equal(app.getDraft('main'), p.accountId);
    }
  },
);
