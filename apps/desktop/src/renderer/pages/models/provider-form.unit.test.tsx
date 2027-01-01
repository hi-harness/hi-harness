import { createRoot, window, document, stub } from './model-test-dom.js';
import { act } from 'react';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ConfiguredModelProvider, SaveConfiguredModelProvider } from '@hi-harness/contracts';

// Radix constructs document fragments directly. Linkedom only exposes the document factory.
Object.defineProperty(globalThis, 'DocumentFragment', {
  configurable: true,
  value: function DocumentFragment() {
    return document.createDocumentFragment();
  },
});
Object.assign(document.createElement('dialog').constructor.prototype, {
  showModal(this: HTMLDialogElement) {
    this.open = true;
  },
  close(this: HTMLDialogElement) {
    this.open = false;
  },
});
Object.defineProperty(globalThis, 'HTMLFormElement', {
  value: document.createElement('form').constructor,
  configurable: true,
});
Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined, configurable: true });
const { client } = await import('../../host/chat-client.js');
const { ProviderForm } = await import('./provider-form.js');
const { SetupModelButton } = await import('./setup-model-button.js');
const { initializeLanguage, t } = await import('../../i18n/locale.js');
initializeLanguage();

const saved: ConfiguredModelProvider = {
  id: 'team',
  name: 'Team',
  revision: 2,
  hasApiKey: true,
  endpoints: [{ protocol: 'responses', baseUrl: 'https://example.org/v1' }],
  models: [{ id: 'child', model: 'm', name: 'Model', enabled: true }],
};
function find(selector: string) {
  const item = document.querySelector<HTMLElement>(selector);
  assert.ok(item, selector);
  return item;
}
async function enter(selector: string, value: string) {
  await act(async () => {
    const input = find(selector);
    // Linkedom leaves an omitted input type unset instead of defaulting to text.
    if (!input.hasAttribute('type')) input.setAttribute('type', 'text');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}
async function openSetup() {
  await act(async () => {
    find('#app button').dispatchEvent(
      Object.assign(new window.Event('click', { bubbles: true, cancelable: true }), {
        detail: 0,
        button: 0,
      }),
    );
  });
}
async function submit() {
  await act(async () => {
    find('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  });
}
function fixture(context: test.TestContext) {
  const root = createRoot(find('#app'));
  context.after(async () => {
    await act(async () => root.unmount());
  });
  const writes: SaveConfiguredModelProvider[] = [];
  context.mock.method(
    client,
    'saveConfiguredModelProvider',
    async (input: SaveConfiguredModelProvider) => {
      writes.push(input);
      return {
        ...saved,
        models: [{ ...saved.models[0]!, id: 'disabled', enabled: false }, ...saved.models],
      };
    },
  );
  return { root, writes };
}

test('the provider form submits a refreshed catalog token and discards it when credentials change', async (context) => {
  const { root, writes } = fixture(context);
  await act(async () =>
    root.render(
      <ProviderForm
        saved={saved}
        presets={[]}
        initialCatalog={{ models: [], discoveryToken: 'refreshed' }}
        onSaved={stub}
        onClose={stub}
      />,
    ),
  );
  await submit();
  assert.deepEqual(writes[0]?.discoveryTokens, ['refreshed']);
  await enter('input[type=password]', 'replacement');
  await submit();
  assert.equal(writes[1]?.apiKey, 'replacement');
  assert.ok(!('discoveryTokens' in writes[1]!));
});

test('remote setup opens a single Responses provider form and selects the first enabled child', async (context) => {
  const { root, writes } = fixture(context);
  const ids: (string | undefined)[] = [];
  context.mock.method(client, 'modelProviderPresets', async () => [
    { id: 'example', name: 'Example', endpoints: saved.endpoints },
  ]);
  context.mock.method(client, 'discoverProviderCatalog', async () => ({
    models: [],
    discoveryToken: 'live',
  }));
  const legacy = context.mock.method(client, 'saveModelProvider', async () => {
    throw Error('unexpected legacy write');
  });
  await act(async () =>
    root.render(
      <SetupModelButton
        direct
        kind="codex"
        protocols={['responses']}
        legacy={false}
        onSaved={(id) => ids.push(id)}
      />,
    ),
  );
  await openSetup();
  assert.equal(document.querySelectorAll('dialog').length, 1);
  assert.match(find('dialog').textContent!, /OpenAI Responses/);
  assert.doesNotMatch(find('dialog').textContent!, /Anthropic Messages|Gemini|Chat Completions/);
  await act(async () => {
    find('.provider-options button').click();
  });
  const click = async (label: string) => {
    const button = [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find(
      (button) => button.textContent === label,
    );
    assert.ok(button, label);
    await act(async () => {
      button.click();
    });
  };
  await click(t('providers.discover'));
  await enter('.provider-section input[aria-label]', 'm');
  await click('+ ' + t('providers.addManually'));
  assert.equal(document.querySelectorAll('.provider-option').length, 1);
  await submit();
  assert.deepEqual(writes[0]?.discoveryTokens, ['live']);
  assert.equal(legacy.mock.callCount(), 0);
  assert.deepEqual(ids, ['child']);
  assert.equal(document.querySelectorAll('dialog').length, 0);
});

test('onboarding opens the provider editor directly and falls back only for a confirmed old Gateway', async (context) => {
  const { root } = fixture(context);
  let legacy = false;
  const paths: string[] = [];
  context.mock.method(globalThis, 'fetch', async (url: string) => {
    paths.push(url);
    if (url.endsWith('/status')) return Response.json({});
    if (url.endsWith('/configured-model-providers') && legacy)
      return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    if (
      url.endsWith('/configured-model-providers') ||
      url.endsWith('/model-configurations') ||
      url.endsWith('/model-provider-presets')
    )
      return Response.json([]);
    throw Error('Unexpected setup read: ' + url);
  });
  for (legacy of [false, true]) {
    paths.length = 0;
    await act(async () =>
      root.render(
        <SetupModelButton
          key={String(legacy)}
          kind="pi"
          protocols={['responses', 'chat-completions', 'gemini', 'anthropic-messages']}
          onSaved={stub}
        />,
      ),
    );
    await openSetup();
    assert.equal(document.querySelectorAll('dialog').length, 1);
    assert.equal(
      find('dialog h2').textContent,
      t(legacy ? 'settings.modelSettings.addModel' : 'providers.add'),
    );
    assert.equal(
      paths.some((path) => path.endsWith('/model-configurations')),
      legacy,
    );
    assert.equal(
      paths.some((path) => path.endsWith('/model-provider-presets')),
      !legacy,
    );
    if (legacy) assert.doesNotMatch(find('dialog').textContent!, /Anthropic Messages|Gemini/);
  }
});

test('changing a runtime policy writes only the selected profile and checks its native catalog', async (context) => {
  const { RuntimeModelSources } = await import('./runtime-policy-settings.js');
  const { root } = fixture(context);
  const profiles = ['work', 'private'].map((profileId) => ({
    profileId,
    hostId: 'local',
    kind: 'codex',
    availability: 'ready' as const,
    modelProtocols: ['responses'] as const,
  }));
  context.mock.method(client, 'runtimeModelPolicies', async () =>
    profiles.map(({ profileId }) => ({
      profileId,
      mode: 'coexist',
      lockedByHost: false,
      revision: 2,
    })),
  );
  const save = context.mock.method(client, 'saveRuntimeModelPolicy', async () => ({
    profileId: 'private',
    mode: 'native-only',
    lockedByHost: false,
    revision: 3,
  }));
  const read = context.mock.method(client, 'models', async () => []);
  const changed = context.mock.fn();
  const navigate = context.mock.fn();
  await act(async () =>
    root.render(
      <RuntimeModelSources profiles={profiles} onConfigureModel={navigate} onChanged={changed} />,
    ),
  );
  assert.equal(read.mock.callCount(), 0);
  assert.equal(save.mock.callCount(), 0);
  await act(async () => {
    find('[aria-label^="private ·"]').click();
  });
  assert.deepEqual(save.mock.calls[0]?.arguments, [
    { profileId: 'private', mode: 'native-only', expectedRevision: 2 },
  ]);
  assert.deepEqual(read.mock.calls[0]?.arguments, ['private']);
  assert.equal(changed.mock.callCount(), 1);
  assert.equal(find('[aria-label^="private ·"]').getAttribute('aria-checked'), 'true');
  assert.equal(find('[aria-label^="work ·"]').getAttribute('aria-checked'), 'false');
  assert.equal(find('[role=status]').textContent, t('providers.noNative'));
  await act(async () => {
    find('.settings-field-group-actions button').click();
  });
  assert.equal(navigate.mock.callCount(), 1);
});

test('preset selection fills advanced fields, focuses the key and unifies manual and discovered models', async (context) => {
  const { root, writes } = fixture(context);
  const preset = {
    id: 'org:team',
    name: 'Organization',
    endpoints: [{ ...saved.endpoints[0]!, authHeader: 'authorization' as const }],
    preferredProtocol: 'responses' as const,
  };
  const custom = { id: 'custom', name: 'Custom', endpoints: [] };
  const render = async (provider?: ConfiguredModelProvider) =>
    act(async () =>
      root.render(
        <ProviderForm
          key={provider?.id ?? 'new'}
          saved={provider}
          presets={[preset, custom]}
          initialCatalog={{
            models: [
              { id: 'm', name: 'Model' },
              { id: 'n', name: 'Other' },
            ],
            discoveryToken: 'initial',
          }}
          onClose={stub}
          onSaved={stub}
        />,
      ),
    );
  const advanced = () => find('.provider-advanced').hasAttribute('open');
  await render();
  assert.ok(advanced());
  let focused = false;
  find('input[type=password]').addEventListener('focus', () => {
    focused = true;
  });
  await act(async () => find('.provider-options button').click());
  assert.equal(focused, true);
  assert.equal(advanced(), false);
  assert.equal((find('.provider-advanced input') as HTMLInputElement).value, preset.name);
  assert.equal((find('input[type=url]') as HTMLInputElement).value, preset.endpoints[0]!.baseUrl);
  await enter('.provider-section input[aria-label]', 'stale-from-first-preset');
  const addDraftButton = () =>
    [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((button) =>
      button.textContent?.includes(t('providers.addManually')),
    )!;
  await act(async () => addDraftButton().click());
  assert.equal(document.querySelectorAll('.provider-option').length, 1);
  await act(async () => find('.provider-options div:last-child button').click());
  assert.ok(advanced());
  assert.equal(document.querySelectorAll('.provider-option').length, 0);
  await render({ ...saved, presetId: preset.id });
  assert.equal(advanced(), false);
  assert.equal(document.querySelectorAll('.provider-option').length, 2);
  assert.equal(document.querySelectorAll('.provider-option input[type=checkbox]').length, 2);
  assert.equal(document.querySelectorAll('.provider-option details').length, 1);
  await enter('.provider-section input[aria-label]', 'manual');
  const button = [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((button) =>
    button.textContent?.includes(t('providers.addManually')),
  )!;
  await act(async () => button.click());
  assert.equal(document.querySelectorAll('.provider-option').length, 3);
  await submit();
  assert.deepEqual(
    writes[0]?.models.map((m) => m.model),
    ['m', 'manual'],
  );
  assert.deepEqual(writes[0]?.discoveryTokens, ['initial']);
  await enter('input[type=url]', 'invalid');
  assert.ok(advanced());
  assert.ok(find('button[type=submit]').hasAttribute('disabled'));
  await enter('input[type=url]', 'https://example.org/v2');
  await submit();
  assert.equal(writes[1]?.discoveryTokens, undefined);
  await render({
    ...saved,
    id: 'invalid',
    presetId: preset.id,
    endpoints: [{ protocol: 'responses', baseUrl: 'not a URL' }],
  });
  assert.ok(advanced());
  await render({ ...saved, id: 'missing', presetId: 'org:missing', presetUnavailable: true });
  assert.ok(advanced());
  assert.match(find('.provider-presets summary').textContent!, /Preset unavailable/);
});

test('providerTestFailure reports protocol, network, auth, and rate-limit reasons without claiming missing admin permissions', async () => {
  const { providerTestFailure } = await import('./provider-form.js');
  const { discoverFailure } = await import('./use-model-settings.js');
  const cases = [
    [providerTestFailure({ ok: false, reason: 'protocol' }, 'responses'), /OpenAI Responses/],
    [providerTestFailure({ ok: false, reason: 'network' }, 'chat-completions'), /cannot reach/i],
    [providerTestFailure({ ok: false, httpStatus: 401 }, 'responses'), /HTTP 401.*API key/i],
    [providerTestFailure({ ok: false, httpStatus: 429 }, 'anthropic-messages'), /HTTP 429.*quota/i],
    [providerTestFailure({ ok: false, httpStatus: 404 }, 'gemini'), /HTTP 404.*model/i],
    [discoverFailure({ code: 'provider_auth_failed' }), /API key/i],
    [discoverFailure({ code: 'gateway_http_502' }), /API key/i],
    [discoverFailure({ code: 'rate_limited' }), /quota/i],
    [discoverFailure({ code: 'unavailable' }), /endpoint.*protocol/i],
  ] as const;
  for (const [message, expected] of cases) {
    assert.match(message, expected);
    assert.doesNotMatch(message, /admin|管理员|Reopen Models/i);
  }
});

test('an untouched policy renders unchecked without saving and only changes the clicked profile', async (context) => {
  const { RuntimePolicySettings } = await import('./runtime-policy-settings.js');
  const { root } = fixture(context);
  const profiles = ['work', 'private'].map((profileId) => ({
    profileId,
    kind: 'codex' as const,
    hostId: 'local',
    availability: 'ready' as const,
    modelProtocols: ['responses'] as const,
  }));
  const policies = profiles.map(({ profileId }) => ({
    profileId,
    revision: 0,
    mode: 'coexist' as const,
    lockedByHost: false,
  }));
  const save = context.mock.method(client, 'saveRuntimeModelPolicy', async () => ({
    ...policies[0],
    revision: 1,
    mode: 'native-only',
  }));
  const onSaved = context.mock.fn();
  await act(async () =>
    root.render(
      <RuntimePolicySettings
        profiles={profiles}
        policies={policies}
        error=""
        retry={stub}
        onConfigureModel={stub}
        onSaved={onSaved}
      />,
    ),
  );
  for (const { profileId } of profiles)
    assert.equal(find('[aria-label^="' + profileId + ' ·"]').getAttribute('aria-checked'), 'false');
  assert.equal(save.mock.callCount(), 0);
  await act(async () => find('[aria-label^="work ·"]').click());
  assert.equal(save.mock.callCount(), 1);
  assert.deepEqual(save.mock.calls[0]?.arguments, [
    { profileId: 'work', expectedRevision: null, mode: 'native-only' },
  ]);
  assert.equal(onSaved.mock.callCount(), 1);
});
