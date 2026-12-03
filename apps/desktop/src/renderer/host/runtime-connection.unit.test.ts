import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

test('settings observe one native sync connection with or without a chat', async (t) => {
  const view = new EventTarget();
  const open = new Set<string>();
  const host = {
    async postMessage({ method, id }: { method: string; id: string }) {
      if (method === 'chatSyncOpen') {
        assert.equal(open.size, 0);
        open.add(id);
      }
      if (method === 'chatSyncClose') open.delete(id);
    },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: Object.assign(view, { webkit: { messageHandlers: { hh: host } } }),
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const { client, runtimeConnection } = await import('./chat-client.js');
  const notify = async (type: 'message' | 'close') => {
    assert.equal(open.size, 1);
    const [id] = open;
    view.dispatchEvent(
      new CustomEvent('hh-chat-sync', { detail: { id, type, event: { type: 'ready' } } }),
    );
    await setImmediate();
  };
  const unsubscribe = runtimeConnection.subscribe(() => {});
  await notify('message');
  const initial = runtimeConnection.getSnapshot();
  await notify('close');
  assert.equal(runtimeConnection.getSnapshot().reconnecting, true);
  const chat = client.watch('test', { onState() {}, onSnapshot() {} });
  await notify('message');
  assert.deepEqual(runtimeConnection.getSnapshot(), {
    reconnecting: false,
    revision: initial.revision + 1,
  });
  chat.close();
  await notify('message');
  assert.equal(runtimeConnection.getSnapshot().revision, initial.revision + 2);
  unsubscribe();
  assert.equal(open.size, 0);
});
