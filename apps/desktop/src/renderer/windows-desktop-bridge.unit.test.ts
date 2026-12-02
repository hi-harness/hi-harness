import assert from 'node:assert/strict';
import test from 'node:test';

test('Windows calls correlate out-of-order replies and discard replies after identity changes', async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const calls: { id: string; action: string }[] = [];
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
  };
  const opened: unknown[] = [];
  page.addEventListener('hh-open-attention', (event) => opened.push((event as CustomEvent).detail));
  host.dispatchEvent(new MessageEvent('message', { data: { petAttention: attention } }));
  assert.deepEqual(opened, [attention]);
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
  const context = { method: 'companionContext', identity: 'current', conversationId: 'chat' };
  const reported = companionContextBridge()!.postMessage(context);
  assert.equal(calls[3]!.action, 'companionContext');
  assert.deepEqual(JSON.parse((calls[3] as { value?: string }).value!), context);
  host.dispatchEvent(new MessageEvent('message', { data: { id: calls[3]!.id, value: null } }));
  await reported;
  t.mock.method(globalThis, 'BroadcastChannel', EventTarget);
  const { notificationSourcePicker } = await import('./native-channels.js');
  assert.equal(notificationSourcePicker(), undefined);
  Object.assign(page, { __hhInstalledWindows: true });
  const { openWindowsChannelAuthorization } = await import('./desktop-bridge.js');
  const flow = { flowId: 'one', expiresAt: '', authorizationUrl: 'https://example.test/login' };
  const opening = openWindowsChannelAuthorization('edition-channel', flow);
  const auth = calls.at(-1)!;
  assert.equal(auth.action, 'openAccountAuthorization');
  host.dispatchEvent(new MessageEvent('message', { data: { id: auth.id, value: null } }));
  await opening;
  await openWindowsChannelAuthorization('other-channel', { ...flow, hosted: true });
  assert.equal(calls.at(-1), auth);
  const picker = notificationSourcePicker()!;
  assert.equal(picker.pluginId, 'windows-notifications');
  const selection = picker.open();
  const call = calls.at(-1)!;
  assert.equal(call.action, 'configureNotificationSources');
  host.dispatchEvent(new MessageEvent('message', { data: { id: call.id, value: null } }));
  await selection;
});
