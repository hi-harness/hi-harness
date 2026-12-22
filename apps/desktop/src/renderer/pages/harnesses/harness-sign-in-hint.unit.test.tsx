import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

let HarnessSignInHint: typeof import('./harness-sign-in-hint.js').HarnessSignInHint;
before(async () => {
  Object.defineProperty(globalThis, 'window', {
    value: {
      addEventListener() {},
      localStorage: { getItem: () => 'en' },
      navigator: { language: 'en' },
    },
    configurable: true,
  });
  ({ HarnessSignInHint } = await import('./harness-sign-in-hint.js'));
  Object.defineProperty(globalThis, 'document', {
    value: { documentElement: { lang: '' } },
    configurable: true,
  });
});
after(() => {
  Reflect.deleteProperty(globalThis, 'window');
  Reflect.deleteProperty(globalThis, 'document');
});

test('Qoder CN sign-in hint renders a resolved private-install command', () => {
  const command = "'/private/node' '/private/qoder/dispatcher.cjs' 'login'";
  const html = renderToStaticMarkup(
    <HarnessSignInHint
      visible
      message="settings.harnessSettings.qoderCnSignIn"
      command={command}
      fallback="qodercn login"
    />,
  );
  assert.match(html, /<code class="cli-code">/);
  assert.ok(html.includes(command.replaceAll("'", '&#x27;')));
  assert.doesNotMatch(html, /qodercn login/);
});

test('Qoder CN sign-in hint falls back to the PATH command and hides without permission', () => {
  const fallback = renderToStaticMarkup(
    <HarnessSignInHint
      visible
      message="settings.harnessSettings.qoderCnSignIn"
      command={undefined}
      fallback="qodercn login"
    />,
  );
  assert.match(fallback, /<code class="cli-code">qodercn login<\/code>/);

  const hidden = renderToStaticMarkup(
    <HarnessSignInHint
      visible={false}
      message="settings.harnessSettings.qoderCnSignIn"
      command="'/private/qodercn' 'login'"
      fallback="qodercn login"
    />,
  );
  assert.equal(hidden, '');
});
