import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ApplicationError } from '@hi-harness/contracts';
import { StorageManager, TopologyCoordinator } from '@hi-harness/storage';
import { createSqliteV2Backend } from '../../../plugins/storage/sqlite/dist/index.js';
import { createAccountAuthentication } from '../dist/index.js';

async function openTestAccounts() {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'hh-identity-device-'));
  const backend = await createSqliteV2Backend({ id: 'identity-device-test', rootDir });
  const topology = new TopologyCoordinator({
    configRevision: 1,
    primaryStorageId: backend.id,
    instances: [
      {
        id: backend.id,
        format: 'sqlite',
        formatVersion: 2,
        state: 'active',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });
  topology.registerBackend(backend);
  const manager = new StorageManager({ topology });
  const auth = createAccountAuthentication(manager.accounts);
  return {
    auth,
    manager,
    async close() {
      await manager.close();
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

test('device pairing, single-active rotation, clear, revocation, logout, and changePassword lifecycle', async () => {
  const env = await openTestAccounts();
  try {
    // 1. Unregistered local guest cannot create pairing code.
    const guestContext = {
      scope: { tenantId: 'local', accountId: 'local-user' },
      principalId: 'local-user',
      requestId: 'r1',
      traceId: 't1',
    };
    await assert.rejects(
      () => env.auth.createPairing(guestContext),
      (err) => err instanceof ApplicationError && err.code === 'forbidden',
    );

    // 2. Register formal account and verify single-active pairing rotation & clear.
    const registered = await env.auth.register({
      username: 'alice@example.com',
      password: 'correct-horse-battery',
    });
    const owner = await env.auth.authenticate(registered.token);

    const firstCode = await env.auth.createPairing(owner);
    const secondCode = await env.auth.createPairing(owner);
    assert.notEqual(firstCode.pairingCode, secondCode.pairingCode);

    // First code was immediately invalidated by rotation.
    await assert.rejects(
      () =>
        env.auth.exchangePairing({
          pairingCode: firstCode.pairingCode,
          device: { platform: 'ios', deviceName: 'Alice iPhone' },
        }),
      (err) => err instanceof ApplicationError && err.code === 'pairing_invalid',
    );

    // Clear destroys the active code too.
    await env.auth.clearPairing(owner);
    await assert.rejects(
      () =>
        env.auth.exchangePairing({
          pairingCode: secondCode.pairingCode,
          device: { platform: 'ios', deviceName: 'Alice iPhone' },
        }),
      (err) => err instanceof ApplicationError && err.code === 'pairing_invalid',
    );

    // 3. Exchange valid code once -> succeeds; replaying fails with pairing_invalid.
    const thirdCode = await env.auth.createPairing(owner);
    const paired = await env.auth.exchangePairing({
      pairingCode: thirdCode.pairingCode,
      device: { platform: 'ios', deviceName: 'Alice iPhone' },
    });
    assert.equal(paired.device.platform, 'ios');
    assert.equal(paired.device.grantSource, 'pairing');
    assert.equal(paired.device.current, true);

    await assert.rejects(
      () =>
        env.auth.exchangePairing({
          pairingCode: thirdCode.pairingCode,
          device: { platform: 'ios', deviceName: 'Replay Phone' },
        }),
      (err) => err instanceof ApplicationError && err.code === 'pairing_invalid',
    );

    // authenticateSession returns device grant for device session, null for regular session.
    const pairedLookup = await env.auth.authenticateSession(paired.token);
    assert.equal(pairedLookup.device?.deviceId, paired.device.deviceId);
    const regularLookup = await env.auth.authenticateSession(registered.token);
    assert.equal(regularLookup.device, null);

    // 4. Device password login creates a second device; re-login with same deviceId reuses it.
    const loggedIn = await env.auth.loginDevice({
      credentials: { username: 'alice@example.com', password: 'correct-horse-battery' },
      device: { platform: 'android', deviceName: 'Alice Pixel' },
    });
    const reloggedIn = await env.auth.loginDevice({
      credentials: { username: 'alice@example.com', password: 'correct-horse-battery' },
      device: {
        deviceId: loggedIn.device.deviceId,
        platform: 'android',
        deviceName: 'Alice Pixel 9',
      },
    });
    assert.equal(reloggedIn.device.deviceId, loggedIn.device.deviceId);
    assert.equal((await env.auth.listDevices(owner)).length, 2);

    // 5. Logout revokes only the current session, keeping DeviceGrant and sibling sessions alive.
    await env.auth.logout(loggedIn.token);
    await assert.rejects(
      () => env.auth.authenticateSession(loggedIn.token),
      (err) => err instanceof ApplicationError && err.code === 'unauthenticated',
    );
    assert.equal(
      (await env.auth.authenticateSession(reloggedIn.token)).device?.deviceId,
      loggedIn.device.deviceId,
    );
    assert.equal((await env.auth.listDevices(owner)).length, 2);

    // 6. Revoke device revokes grant and all sessions for that device; other device stays valid.
    assert.equal(await env.auth.revokeDevice(owner, loggedIn.device.deviceId), true);
    assert.equal(await env.auth.revokeDevice(owner, loggedIn.device.deviceId), false);
    await assert.rejects(
      () => env.auth.authenticateSession(reloggedIn.token),
      (err) => err instanceof ApplicationError && err.code === 'unauthenticated',
    );
    assert.equal((await env.auth.listDevices(owner)).length, 1);
    assert.equal(
      (await env.auth.authenticateSession(paired.token)).device?.deviceId,
      paired.device.deviceId,
    );

    // 7. changePassword from a paired device preserves its deviceId while invalidating regular session.
    const changed = await env.auth.changePassword(
      pairedLookup.context,
      {
        currentPassword: 'correct-horse-battery',
        newPassword: 'new-correct-horse-battery',
      },
      paired.device.deviceId,
    );
    await assert.rejects(
      () => env.auth.authenticateSession(registered.token),
      (err) => err instanceof ApplicationError && err.code === 'unauthenticated',
    );
    assert.equal(
      (await env.auth.authenticateSession(changed.token)).device?.deviceId,
      paired.device.deviceId,
    );
  } finally {
    await env.close();
  }
});

test('external account supports pairing but rejects password device login; device login rate limiter is isolated from local login', async () => {
  const env = await openTestAccounts();
  try {
    const ext = await env.auth.loginExternal({
      provider: 'sso',
      subject: 'user-42',
      displayName: 'Bob External',
    });
    const extOwner = await env.auth.authenticate(ext.token);
    const code = await env.auth.createPairing(extOwner);
    const paired = await env.auth.exchangePairing({
      pairingCode: code.pairingCode,
      device: { platform: 'web', deviceName: 'Bob Browser' },
    });
    assert.equal(paired.account.kind, 'external');
    assert.equal(paired.device.platform, 'web');

    await assert.rejects(
      () =>
        env.auth.loginDevice({
          credentials: { username: 'sso:user-42', password: 'any-long-password-123' },
          device: { platform: 'ios', deviceName: 'Bob iPhone' },
        }),
      (err) => err instanceof ApplicationError && err.code === 'invalid_request',
    );

    // Register local user, exhaust deviceLoginLimiter on that username, verify local login still succeeds.
    await env.auth.register({
      username: 'carol@example.com',
      password: 'carol-secret-password',
    });
    for (let i = 0; i < 8; i++) {
      await assert.rejects(
        () =>
          env.auth.loginDevice({
            credentials: { username: 'carol@example.com', password: 'wrong-password-123' },
            device: { platform: 'ios', deviceName: 'Attacker' },
          }),
        (err) => err instanceof ApplicationError && err.code === 'unauthenticated',
      );
    }
    await assert.rejects(
      () =>
        env.auth.loginDevice({
          credentials: { username: 'carol@example.com', password: 'carol-secret-password' },
          device: { platform: 'ios', deviceName: 'Attacker' },
        }),
      (err) => err instanceof ApplicationError && err.code === 'rate_limited',
    );

    // Local login limiter is completely unaffected.
    const localLogin = await env.auth.login({
      username: 'carol@example.com',
      password: 'carol-secret-password',
    });
    assert.equal(localLogin.account.username, 'carol@example.com');
  } finally {
    await env.close();
  }
});

test('pairing rate limiter isolates failures and throttling per clientKey so one IP cannot lock out another', async () => {
  const env = await openTestAccounts();
  try {
    const reg = await env.auth.register({
      username: 'dave@example.com',
      password: 'dave-secret-password-123',
    });
    const owner = await env.auth.authenticate(reg.token);
    const issued = await env.auth.createPairing(owner);

    // Attacker IP sends 8 invalid pairing codes and hits per-IP lockout.
    for (let i = 0; i < 8; i++) {
      await assert.rejects(
        () =>
          env.auth.exchangePairing({
            pairingCode: `invalid-code-${i}-12345678901234567890`,
            device: { platform: 'ios', deviceName: 'Scanner' },
            clientKey: '203.0.113.10',
          }),
        (err) => err instanceof ApplicationError && err.code === 'pairing_invalid',
      );
    }

    // Attacker IP (both bare IPv4 and IPv4-mapped IPv6) is locked out even with the valid code.
    for (const attackerKey of ['203.0.113.10', '::ffff:203.0.113.10']) {
      await assert.rejects(
        () =>
          env.auth.exchangePairing({
            pairingCode: issued.pairingCode,
            device: { platform: 'ios', deviceName: 'Scanner' },
            clientKey: attackerKey,
          }),
        (err) => err instanceof ApplicationError && err.code === 'rate_limited',
      );
    }

    // Repeated locked-out spam from attacker IP does not exhaust global budget for other IPs.
    for (let i = 0; i < 20; i++) {
      await assert.rejects(
        () =>
          env.auth.exchangePairing({
            pairingCode: 'still-locked-out-12345678901234567890',
            device: { platform: 'ios', deviceName: 'Scanner' },
            clientKey: '203.0.113.10',
          }),
        (err) => err instanceof ApplicationError && err.code === 'rate_limited',
      );
    }

    // Legitimate client from a different IP pairs cleanly with the valid code.
    const paired = await env.auth.exchangePairing({
      pairingCode: issued.pairingCode,
      device: { platform: 'ios', deviceName: 'Dave iPhone' },
      clientKey: '198.51.100.7',
    });
    assert.equal(paired.account.username, 'dave@example.com');
    assert.equal(paired.device.deviceName, 'Dave iPhone');
  } finally {
    await env.close();
  }
});

test('only verified device keys resolve key-bound sessions, with one pairing slot per owner', async (t) => {
  const env = await openTestAccounts();
  t.after(() => env.close());
  const { auth } = env;
  const registered = await auth.register({
    username: 'keys@example.com',
    password: 'correct-horse-battery',
  });
  const owner = await auth.authenticate(registered.token);
  const key = { hostId: 'runtime', signPublic: 'signing-key', dhPublic: 'exchange-key' };
  const device = { platform: 'android', deviceName: 'Phone' };
  const original = await auth.createPairing(owner);
  const { pairingCode } = await auth.createPairing(owner, key.hostId);
  await assert.rejects(auth.exchangePairing({ ...original, device }), { code: 'pairing_invalid' });
  await assert.rejects(auth.exchangePairing({ pairingCode, device }), { code: 'pairing_invalid' });
  await assert.rejects(
    auth.exchangeKeyPairing({ pairingCode, device, key: { ...key, hostId: 'other' } }),
    { code: 'pairing_invalid' },
  );
  await assert.rejects(
    auth.exchangeKeyPairing({
      pairingCode,
      device,
      key,
      scope: { ...owner.scope, accountId: 'other' },
    }),
    { code: 'pairing_invalid' },
  );
  const paired = await auth.exchangeKeyPairing({ pairingCode, device, key, scope: owner.scope });
  const session = { ...key, sessionId: paired.sessionId };
  await assert.rejects(auth.exchangeKeyPairing({ pairingCode, device, key }), {
    code: 'pairing_invalid',
  });
  await assert.rejects(auth.authenticateSession(session.sessionId), { code: 'unauthenticated' });
  for (const field of Object.keys(session))
    await assert.rejects(auth.authenticateDeviceKey({ ...session, [field]: 'changed' }), {
      code: 'unauthenticated',
    });
  assert.equal((await auth.authenticateDeviceKey(session)).device.deviceId, paired.device.deviceId);
  await auth.logoutDeviceKey(session);
  await assert.rejects(auth.authenticateDeviceKey(session), { code: 'unauthenticated' });
});
