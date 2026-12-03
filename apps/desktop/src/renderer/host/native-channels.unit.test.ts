import assert from 'node:assert/strict';
import test from 'node:test';

test('file reveal sends the exact path and current identity through the native bridge', async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const calls: unknown[] = [];
  let failure = false;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      dispatchEvent: () => true,
      webkit: {
        messageHandlers: {
          hh: {
            async postMessage(input: unknown) {
              calls.push(input);
              if (failure) throw new Error('not_found');
            },
          },
        },
      },
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const { activateFileReference } = await import('./native-channels.js');
  const { rememberIdentity } = await import('./account-client.js');
  rememberIdentity({ session: null, revision: 'identity-before-switch' });
  rememberIdentity({ session: null, revision: 'identity-current' });
  const path = '/Users/example/Team Plan/报告.md';
  assert.equal(await activateFileReference(path), 'revealed');
  assert.deepEqual(calls, [{ method: 'revealLocalFile', identity: 'identity-current', path }]);
  failure = true;
  await assert.rejects(activateFileReference(path), /not_found/);
});
