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
});
