import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

test('Windows calls correlate out-of-order replies and discard replies after identity changes', async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const calls: { id: string; action: string; value?: string }[] = [];
  const host = Object.assign(new EventTarget(), {
    postMessage: (value: (typeof calls)[number]) => calls.push(value),
  });
  const page = Object.assign(new EventTarget(), {
    __hhWindowsHost: true,
    chrome: { webview: host },
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: page });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const { companionContextBridge, desktopBridge, windowsRequest } = await import(
    './desktop-bridge.js'
  );
  assert.equal(desktopBridge(), undefined);
  const attention = {
    identity: 'current',
    kind: 'result',
    conversationId: 'chat',
    messageId: 'reply',
    deliveryId: 'navigation-2',
  };
  const opened: unknown[] = [];
  page.addEventListener('hh-open-attention', (event) => opened.push((event as CustomEvent).detail));
  host.dispatchEvent(new MessageEvent('message', { data: { petAttention: attention } }));
  assert.deepEqual(opened, [attention]);
  page.addEventListener('hh-open-pets', (event) => opened.push((event as CustomEvent).detail));
  host.dispatchEvent(
    new MessageEvent('message', { data: { petOpen: true, deliveryId: 'settings-3' } }),
  );
  assert.deepEqual(opened[1], { deliveryId: 'settings-3' });
  const panels: boolean[] = [];
  page.addEventListener('hh-pet-panel', (event) => panels.push((event as CustomEvent).detail));
  for (const petPanelOpen of [true, 'false', false])
    host.dispatchEvent(new MessageEvent('message', { data: { petPanelOpen } }));
  assert.deepEqual(panels, [true, false]);
  const folder = windowsRequest('chooseProjectDirectory');
  const login = windowsRequest('openAccountAuthorization', 'https://example.test');
  host.dispatchEvent(new MessageEvent('message', { data: { id: calls[1]!.id, value: null } }));
  assert.equal(await login, null);
  page.dispatchEvent(new Event('hh-identity-changed'));
  await assert.rejects(folder, /identity_changed/);
  host.dispatchEvent(new MessageEvent('message', { data: { id: calls[0]!.id, value: 'old' } }));
  const cancelled = windowsRequest('chooseProjectDirectory');
  host.dispatchEvent(new MessageEvent('message', { data: { id: calls[2]!.id, value: null } }));
  assert.equal(await cancelled, null);
  const context = {
    method: 'companionContext',
    identity: 'current',
    conversationId: 'chat',
    deliveryId: attention.deliveryId,
  };
  const reported = companionContextBridge()!.postMessage(context);
  assert.equal(calls[3]!.action, 'companionContext');
  assert.deepEqual(JSON.parse((calls[3] as { value?: string }).value!), context);
  host.dispatchEvent(new MessageEvent('message', { data: { id: calls[3]!.id, value: null } }));
  await reported;
  t.mock.method(globalThis, 'BroadcastChannel', EventTarget);
  const { notificationSourcePicker } = await import('./native-channels.js');
  assert.equal(notificationSourcePicker(), undefined);
  Object.assign(page, { __hhInstalledWindows: true });
  const { desktopCodexBridge, windowsCodexBridge, openWindowsChannelAuthorization } = await import(
    './desktop-bridge.js'
  );
  assert.equal(desktopCodexBridge(), undefined);
  Object.assign(page, { __hhWindowsCodex: true });
  assert.equal(desktopCodexBridge(), windowsCodexBridge);
  const flow = { flowId: 'one', expiresAt: '', authorizationUrl: 'https://example.test/login' };
  const opening = openWindowsChannelAuthorization('edition-channel', flow);
  const auth = calls.at(-1)!;
  assert.equal(auth.action, 'openAccountAuthorization');
  host.dispatchEvent(new MessageEvent('message', { data: { id: auth.id, value: null } }));
  await opening;
  await openWindowsChannelAuthorization('other-channel', { ...flow, hosted: true });
  assert.equal(calls.at(-1), auth);
  Object.assign(page, { __hhWindowsNotifications: false });
  assert.equal(notificationSourcePicker(), undefined);
  Object.assign(page, { __hhWindowsNotifications: true });
  const picker = notificationSourcePicker()!;
  assert.equal(picker.pluginId, 'windows-notifications');
  Object.assign(page, {
    document: { documentElement: { classList: { contains: (name: string) => name === 'dark' } } },
  });
  const selection = picker.open();
  const call = calls.at(-1)!;
  assert.equal(call.action, 'configureNotificationSources');
  const request = JSON.parse((call as { value?: string }).value!);
  assert.equal(request.colorMode, 'dark');
  assert.equal(typeof request.identity, 'string');
  host.dispatchEvent(new MessageEvent('message', { data: { id: call.id, value: null } }));
  await selection;

  const storageEvents: string[] = [];
  page.addEventListener('hh-storage-restart', (event) => {
    const status = (event as CustomEvent<{ status?: string }>).detail?.status;
    if (status) storageEvents.push(status);
  });
  host.dispatchEvent(new MessageEvent('message', { data: { storageReady: true } }));
  host.dispatchEvent(new MessageEvent('message', { data: { storageRecovered: true } }));
  assert.deepEqual(storageEvents, ['ready', 'recovered']);

  const storageCall = windowsRequest(
    'storageInstances',
    JSON.stringify({
      method: 'storageInstances',
      identity: 'current',
      command: { action: 'list' },
    }),
  );
  const storageReq = calls.at(-1)!;
  assert.equal(storageReq.action, 'storageInstances');
  host.dispatchEvent(
    new MessageEvent('message', {
      data: { id: storageReq.id, value: JSON.stringify({ snapshot: { configRevision: 1 } }) },
    }),
  );
  assert.equal(await storageCall, JSON.stringify({ snapshot: { configRevision: 1 } }));

  const conflictCall = windowsRequest('storageInstances', '{}');
  host.dispatchEvent(
    new MessageEvent('message', { data: { id: calls.at(-1)!.id, error: 'conflict' } }),
  );
  await assert.rejects(conflictCall, /^Error: conflict$/);

  const identityCall = windowsRequest('storageInstances', '{}');
  host.dispatchEvent(
    new MessageEvent('message', { data: { id: calls.at(-1)!.id, error: 'identity_changed' } }),
  );
  await assert.rejects(identityCall, /^Error: identity_changed$/);

  await t.test(
    'team sign-in opens once and standalone sign-in still uses the edition bridge',
    async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { accountRequest } = await import('./account-client.js');
      const authorizationUrl = 'https://example.test/login';
      const paths: string[] = [];
      const starts = [{ authorizationOpened: true }, { authorizationUrl }];
      t.mock.method(globalThis, 'fetch', async (path: string) => {
        paths.push(path);
        if (path === '/hh-account/externalStart') return Response.json(starts.shift());
        assert.equal(path, '/hh-account/externalComplete');
        return Response.json({ status: 'ready' });
      });
      for (const team of [true, false]) {
        const before = calls.length;
        const signIn = accountRequest('externalLogin', { providerId: 'example' });
        await setImmediate();
        assert.equal(calls.length, before + (team ? 0 : 1));
        if (!team) {
          const request = calls.at(-1)!;
          assert.equal(request.action, 'openAccountAuthorization');
          assert.equal(request.value, authorizationUrl);
          host.dispatchEvent(
            new MessageEvent('message', { data: { id: request.id, value: null } }),
          );
          await setImmediate();
        }
        t.mock.timers.tick(2000);
        assert.deepEqual(await signIn, { ok: true });
        assert.deepEqual(paths.splice(0), [
          '/hh-account/externalStart',
          '/hh-account/externalComplete',
        ]);
      }
    },
  );
});
