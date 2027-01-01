import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { initializeLanguage } from '../../i18n/locale.js';

const broadcastChannel = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
let language = 'zh-CN';
const nativeWindow = {
  addEventListener() {},
  removeEventListener() {},
  localStorage: { getItem: () => language },
  navigator: { language },
  __hhDesktopLanguage: language as unknown,
};
let settings: typeof import('./model-settings.js');

function initializeLanguageFor(value: 'zh-CN' | 'en') {
  nativeWindow.__hhDesktopLanguage = value;
  language = value;
  // initializeLanguage only touches document.documentElement.lang. Keep document absent while
  // rendering so React Aria skips its browser-only focus listeners.
  Object.defineProperty(globalThis, 'document', {
    value: { documentElement: { lang: '' } },
    configurable: true,
  });
  try {
    initializeLanguage();
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
  }
}

before(async () => {
  Object.defineProperties(globalThis, {
    window: { value: nativeWindow, configurable: true },
    BroadcastChannel: { value: undefined, configurable: true },
  });
  settings = await import('./model-settings.js');
});
after(() => {
  Reflect.deleteProperty(globalThis, 'window');
  Reflect.deleteProperty(globalThis, 'document');
  if (broadcastChannel) Object.defineProperty(globalThis, 'BroadcastChannel', broadcastChannel);
  else Reflect.deleteProperty(globalThis, 'BroadcastChannel');
});

test('the max output tokens field parses positive integers and rejects other input', () => {
  assert.equal(settings.parseMaxOutputTokens(''), null);
  assert.equal(settings.parseMaxOutputTokens('   '), null);
  assert.equal(settings.parseMaxOutputTokens('4096'), 4096);
  assert.equal(settings.parseMaxOutputTokens(' 2048 '), 2048);
  for (const raw of ['0', '-1', '1.5', '1e3', 'abc', '9007199254740992'])
    assert.equal(settings.parseMaxOutputTokens(raw), undefined, raw);
});

test('the output token limit field explains the Responses limit and disables it for Chat Completions', () => {
  initializeLanguageFor('zh-CN');
  const supported = renderToStaticMarkup(
    <settings.MaxOutputTokensField protocol="responses" value="2048" onChange={() => {}} />,
  );
  assert.match(supported, /输出 Token 上限/);
  assert.match(supported, /max_output_tokens/);
  assert.match(supported, /value="2048"/);
  assert.doesNotMatch(supported, /disabled=""/);
  const unsupported = renderToStaticMarkup(
    <settings.MaxOutputTokensField protocol="chat-completions" value="2048" onChange={() => {}} />,
  );
  assert.match(unsupported, /不支持/);
  assert.match(unsupported, /disabled=""/);
  assert.doesNotMatch(unsupported, /value="2048"/);

  initializeLanguageFor('en');
  const english = renderToStaticMarkup(
    <settings.MaxOutputTokensField protocol="chat-completions" value="2048" onChange={() => {}} />,
  );
  assert.match(english, /cannot honor/);
  assert.match(english, /disabled=""/);
});

test('conversation model settings keep goal choices without duplicating provider management', () => {
  const render = (goalTitle?: string) =>
    renderToStaticMarkup(
      <settings.RuntimeConversationModels
        goalTitle={goalTitle}
        label="Goal choice"
        value="example"
        options={[{ value: 'example', label: 'Example' }]}
        placeholder=""
        disabled={false}
        busy={false}
        error=""
        nextRunNote=""
        onSave={async () => true}
      />,
    );
  for (const locale of ['en', 'zh-CN'] as const) {
    initializeLanguageFor(locale);
    assert.equal(render(), '');
    const goal = render('Example goal');
    assert.match(goal, /Example goal/);
    assert.doesNotMatch(
      goal,
      /Main chat model|主聊模型|Side chat title model|旁聊标题模型|Custom models|自定义模型/i,
    );
  }
});

test('Models filters selection profiles using installation status without requesting policies or connecting', async (context) => {
  initializeLanguageFor('en');
  const { loadSettings } = await import('./use-model-settings.js');
  const { client } = await import('../../host/chat-client.js');
  const { clearHarnessInstallationsCache, UNCONNECTED_OPENCODE_PROFILE_ID } = await import(
    './use-runtime-catalogs.js'
  );
  clearHarnessInstallationsCache();
  const installations = context.mock.method(client, 'harnessInstallations', async () => ({
    pi: false,
    opencode: true,
  }));
  const requests: string[] = [];
  context.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    const path = url.split('?')[0];
    if (path === '/hh-api/v1/status')
      return Response.json({ capabilities: { configuredModelProviders: true } });
    if (path === '/hh-api/v1/configured-model-providers')
      return Response.json([
        {
          id: 'team',
          name: 'Team',
          revision: 1,
          hasApiKey: false,
          endpoints: [{ protocol: 'responses', baseUrl: 'https://example.org/v1' }],
          models: [{ id: 'child', model: 'm', name: 'Example', enabled: true }],
        },
      ]);
    if (path === '/hh-api/v1/model-configurations')
      return Response.json(
        ['responses', 'chat-completions', 'gemini', 'anthropic-messages'].map((protocol) => ({
          id: protocol,
          name: 'Legacy ' + protocol,
          model: 'old',
          protocol,
          revision: 1,
          hasApiKey: false,
        })),
      );
    if (path === '/hh-api/v1/model-provider-presets') return Response.json([]);
    if (path === '/hh-api/v1/runtime-profiles')
      return Response.json([
        {
          profileId: 'work',
          kind: 'codex',
          hostId: 'h',
          availability: 'ready',
          modelProtocols: ['responses'],
          externalProviderMode: 'native-only',
        },
        ...['pi', 'antigravity', 'offline', UNCONNECTED_OPENCODE_PROFILE_ID].map((kind) => ({
          profileId: kind,
          kind,
          hostId: 'h',
          availability: kind === 'offline' ? 'unavailable' : 'ready',
          modelProtocols: kind === 'antigravity' ? [] : ['responses'],
        })),
      ]);
    throw Error('Unexpected request ' + url);
  });
  const data = await loadSettings();
  assert.equal(requests.length, 5);
  assert.equal(installations.mock.callCount(), 1);
  assert.deepEqual(
    data.profiles.map((p) => p.profileId),
    ['work'],
  );
  assert.ok(requests.some((url) => url.includes('selection')));
  const render = (items: typeof data.items) =>
    renderToStaticMarkup(
      <settings.ModelSettingsContent data={{ ...data, items }} onChanged={async () => {}} />,
    );
  const html = render(data.items);
  for (const text of [
    'provider-settings-card',
    'Add provider',
    'Team',
    'Codex is set to native-only',
    'Legacy responses',
    'Legacy chat-completions',
  ])
    assert.ok(html.includes(text), text);
  assert.doesNotMatch(
    html,
    /Native models only|Model sources|Legacy gemini|Legacy anthropic-messages/,
  );
  assert.doesNotMatch(render([]), /Legacy custom models/);
  clearHarnessInstallationsCache();
  installations.mock.mockImplementation(async () => {
    throw Error('offline');
  });
  assert.deepEqual(
    (await loadSettings()).profiles.map((p) => p.profileId),
    ['work', 'pi'],
  );
  const ready = ['codex', 'pi', 'opencode'].map((kind) => ({
    kind,
    profileId: kind,
    hostId: 'h',
    availability: 'ready',
    modelProtocols: ['responses'],
    externalProviderMode: 'native-only',
  }));
  context.mock.method(client, 'profiles', async () => [
    ...ready,
    { ...ready[0], kind: 'antigravity', profileId: 'agy', modelProtocols: [] },
    ...Array.from({ length: 7 }, (_, i) => ({
      ...ready[0],
      profileId: 'offline' + i,
      availability: 'unavailable',
    })),
  ]);
  installations.mock.mockImplementation(async () => ({ pi: true, opencode: true }));
  const windows = await loadSettings();
  assert.deepEqual(
    windows.profiles.map((p) => p.profileId),
    ['codex', 'pi', 'opencode'],
  );
  assert.match(
    renderToStaticMarkup(
      <settings.ModelSettingsContent data={windows} onChanged={async () => {}} />,
    ),
    /All 3 compatible runtimes are set to native-only/,
  );
  clearHarnessInstallationsCache();
  assert.deepEqual(settings.legacyProtocols, ['responses', 'chat-completions']);
});
