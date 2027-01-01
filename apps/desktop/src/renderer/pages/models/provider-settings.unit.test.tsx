import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  resolveModelMetadata,
  type ChatProfile,
  type ConfiguredModelProvider,
  type GatewayStatus,
} from '@hi-harness/contracts';

let compatibility: typeof import('./model-compatibility-badges.js');
let settings: typeof import('./use-model-settings.js');
let form: typeof import('./provider-form.js');
let ui: typeof import('./provider-settings.js');
let policies: typeof import('./runtime-policy-settings.js');
const saved: ConfiguredModelProvider = {
  name: 'Team',
  id: 'provider',
  revision: 3,
  hasApiKey: true,
  presetId: 'team:test',
  presetUnavailable: true,
  endpoints: [{ protocol: 'responses', baseUrl: 'https://example.org/v1' }],
  models: [
    {
      id: 'child',
      model: 'm',
      name: 'Reasoner',
      enabled: true,
      resolvedMetadata: resolveModelMetadata({ liveCatalog: { contextWindow: 200000 } }),
    },
  ],
};
const profile: ChatProfile = {
  profileId: 'work',
  kind: 'codex',
  hostId: 'h',
  availability: 'ready',
  modelProtocols: ['responses'],
};
const status: GatewayStatus = { execution: 'external', protocolVersion: 1, persistence: 'sqlite' };

const channel = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
before(async () => {
  Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined, configurable: true });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener() {},
      removeEventListener() {},
      localStorage: { getItem: () => 'en' },
    },
  });
  const { initializeLanguage } = await import('../../i18n/locale.js');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { documentElement: {} },
  });
  initializeLanguage();
  Reflect.deleteProperty(globalThis, 'document');
  compatibility = await import('./model-compatibility-badges.js');
  settings = await import('./use-model-settings.js');
  form = await import('./provider-form.js');
  ui = await import('./provider-settings.js');
  policies = await import('./runtime-policy-settings.js');
});
after(() => {
  Reflect.deleteProperty(globalThis, 'window');
  if (channel) Object.defineProperty(globalThis, 'BroadcastChannel', channel);
});

test('legacy requires a missing capability, structured not_found and a successful flat read', async () => {
  let reads = 0;
  const api = (code: string) => ({
    configuredModelProviders: async () => {
      throw Object.assign(new Error('Gateway'), { code });
    },
    modelConfigurations: async () => {
      reads++;
      return [];
    },
  });
  for (const code of [
    'forbidden',
    'conflict',
    'invalid_request',
    'unauthenticated',
    'gateway_http_404',
    'offline',
  ])
    await assert.rejects(
      settings.readProviders(api(code), async () => status),
      { code },
    );
  for (const configuredModelProviders of [true, false])
    await assert.rejects(
      settings.readProviders(api('not_found'), async () => ({
        ...status,
        capabilities: { configuredModelProviders },
      })),
      { code: 'not_found' },
    );
  assert.equal(reads, 0);
  const result = await settings.readProviders(api('not_found'), async () => status);
  assert.equal(result.legacy, true);
  assert.equal(reads, 1);
  await assert.rejects(
    settings.readProviders(
      {
        ...api('not_found'),
        modelConfigurations: async () => {
          throw Error('forbidden');
        },
      },
      async () => status,
    ),
    /forbidden/,
  );
});

test('provider settings summarize compatibility and keep technical details off the list', () => {
  const html = renderToStaticMarkup(
    <ui.ProviderSettings
      providers={[saved]}
      presets={[]}
      profiles={[
        profile,
        { ...profile, kind: 'pi', profileId: 'private', externalProviderMode: 'native-only' },
      ]}
      onChanged={async () => {}}
    />,
  );
  for (const text of [
    'Team',
    'Reasoner',
    '200K',
    'Enabled 1/1 models',
    'Available in Codex · Pi is set to native-only',
    'Preset unavailable',
  ])
    assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /https:|API key saved|OpenAI Responses|Live|Native-only/);
  const input = settings.providerInput(saved);
  assert.deepEqual(input.models, [{ id: 'child', model: 'm', name: 'Reasoner', enabled: true }]);
  assert.equal(input.expectedRevision, 3);
  assert.equal('hasApiKey' in input, false);
  assert.throws(() => settings.saveProvider({ ...input, name: 'a'.repeat(115000) }), /too_large/);
});

test('provider form uses saved credentials only for unchanged endpoints and validates capacity separately from input', () => {
  const endpoint = saved.endpoints[0]!;
  const other = { ...endpoint, baseUrl: 'https://other.example/v1' };
  assert.equal(form.requiresNewKey(saved, [other]), true);
  assert.equal(
    form.requiresNewKey(saved, [{ ...endpoint, baseUrl: 'https://example.org/v2' }]),
    false,
  );
  assert.deepEqual(form.discoveryInput(saved, endpoint, ''), {
    providerConfigId: saved.id,
    protocol: 'responses',
  });
  assert.deepEqual(form.discoveryInput(saved, other, 'fresh'), { ...other, apiKey: 'fresh' });
  assert.equal(form.validLimits({ contextWindow: 2048, maxOutputTokens: 2048 }), false);
  assert.equal(form.validLimits({ maxInputTokens: 1024, maxOutputTokens: 2048 }), true);
  assert.equal(form.validLimits({}), true);
  assert.equal(form.validLimits({ contextWindow: -1 }), false);
});

test('runtime policy shows a disabled native-only control and explains the host lock', () => {
  const html = renderToStaticMarkup(
    <policies.RuntimePolicySettings
      profiles={[profile]}
      policies={[{ profileId: 'work', revision: 0, mode: 'native-only', lockedByHost: true }]}
      error=""
      onSaved={() => {}}
      onConfigureModel={() => {}}
      retry={() => {}}
    />,
  );
  assert.match(html, /disabled=""/);
  assert.match(html, /aria-checked="true"/);
  assert.match(html, /host administrator/);
});

test('runtime model catalog failure can only show flat rows on confirmed legacy runtimes', async () => {
  const { savedModelsAfterFailure } = await import('./runtime-models.js');
  const items = [
    {
      id: 'legacy',
      name: 'Legacy',
      model: 'old',
      protocol: 'responses' as const,
      hasApiKey: true,
      revision: 2,
    },
  ];
  assert.deepEqual(
    await savedModelsAfterFailure(async () => ({ legacy: false, providers: [saved] })),
    [],
  );
  const legacy = await savedModelsAfterFailure(async () => ({
    legacy: true,
    providers: [],
    items,
  }));
  assert.equal(legacy[0]?.configurationId, 'legacy');
});

test('memory settings share enabled provider models with graph and retain native, account and legacy IDs', async () => {
  const { memoryModelOptions } = await import('../memory/memory-settings.js');
  const catalog = await memoryModelOptions(
    {
      profiles: async () => [profile],
      models: async () => [{ id: 'native', name: 'Native', source: 'native' }],
      modelProviders: async () => [{ id: 'account', name: 'Account', runtimes: {} }],
      providerModels: async () => [{ id: 'remote', name: 'Remote', source: 'custom' }],
    },
    async () => ({
      legacy: false,
      providers: [
        { ...saved, models: [...saved.models, { ...saved.models[0]!, id: 'off', enabled: false }] },
      ],
      items: [
        {
          id: 'legacy',
          model: 'old',
          name: 'Old',
          hasApiKey: false,
          revision: 1,
          protocol: 'gemini',
        },
      ],
    }),
  );
  assert.equal(catalog.incomplete, false);
  assert.equal(catalog.options.length, 4);
  assert.equal(catalog.options.find((o) => o.key === 'child')?.contextWindow, 200000);
  assert.equal(
    catalog.options.find((o) => o.key === 'off'),
    undefined,
  );
  assert.ok(catalog.options.some((o) => o.accountProviderId === 'account'));
  assert.ok(catalog.options.some((o) => o.profileId === 'work'));
  assert.ok(catalog.options.some((o) => o.configurationId === 'legacy'));
});

test('the desktop transport preserves structured authorization and conflict errors without write retries', async (context) => {
  const { client } = await import('../../host/chat-client.js');
  const requests: string[] = [];
  const errors = ['not_found', 'forbidden', 'conflict', 'invalid_request', 'unauthenticated'];
  Object.assign(window, {
    dispatchEvent() {
      return true;
    },
  });
  context.mock.method(globalThis, 'fetch', async (url: string) => {
    const code = errors[requests.length];
    requests.push(url);
    return Response.json({ error: { code } }, { status: code === 'not_found' ? 404 : 403 });
  });
  for (const code of errors)
    await assert.rejects(client.saveConfiguredModelProvider(settings.providerInput(saved)), {
      code,
      message: code,
    });
  assert.deepEqual(
    requests,
    errors.map(() => '/hh-api/v1/configured-model-providers'),
  );
});

test('localized provider rows distinguish input-only capacity from total context', async () => {
  const { initializeLanguage, t } = await import('../../i18n/locale.js');
  const switchLanguage = (language: string) => {
    Object.assign(window, { localStorage: { getItem: () => language } });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { documentElement: {} },
    });
    initializeLanguage();
    Reflect.deleteProperty(globalThis, 'document');
  };
  try {
    switchLanguage('zh-CN');
    const entry = {
      ...saved.models[0]!,
      resolvedMetadata: resolveModelMetadata({ userOverride: { maxInputTokens: 128000 } }),
    };
    const html = renderToStaticMarkup(
      <ui.ProviderSettings
        providers={[{ ...saved, models: [entry] }]}
        presets={[]}
        profiles={[profile]}
        onChanged={async () => {}}
      />,
    );
    assert.ok(html.includes(t('providers.missing')));
    assert.match(html, /已启用 1\/1 个模型 · 可用于 Codex/);
    assert.doesNotMatch(html, /128K|128,000|未知/);
  } finally {
    switchLanguage('en');
  }
});

test('compatibility summaries restrict bearer anthropic-messages endpoints to Claude Code', () => {
  const bearerProvider: ConfiguredModelProvider = {
    ...saved,
    endpoints: [
      {
        protocol: 'anthropic-messages',
        baseUrl: 'https://anthropic.example.org',
        authHeader: 'authorization',
      },
    ],
  };
  const html = renderToStaticMarkup(
    <ui.ProviderSettings
      providers={[bearerProvider]}
      presets={[]}
      profiles={[
        {
          profileId: 'claude',
          kind: 'claude-code',
          hostId: 'h',
          availability: 'ready',
          modelProtocols: ['anthropic-messages'],
        },
        {
          profileId: 'pi',
          kind: 'pi',
          hostId: 'h',
          availability: 'ready',
          modelProtocols: ['responses', 'chat-completions', 'anthropic-messages', 'gemini'],
        },
      ]}
      onChanged={async () => {}}
    />,
  );
  assert.match(html, /Available in Claude Code/);
  assert.doesNotMatch(html, /Pi/);
});

test('runtime details show one provider link and independent controls per eligible profile', () => {
  const html = renderToStaticMarkup(
    <policies.RuntimePolicySettings
      profiles={[
        profile,
        { ...profile, profileId: 'personal', modelProtocols: ['responses', 'chat-completions'] },
        { ...profile, profileId: 'unsupported', modelProtocols: [] },
      ]}
      policies={[
        { profileId: 'work', revision: 3, mode: 'coexist', lockedByHost: false },
        { profileId: 'personal', revision: 4, mode: 'native-only', lockedByHost: false },
        { profileId: 'unsupported', revision: 0, mode: 'coexist', lockedByHost: false },
      ]}
      error=""
      onSaved={() => {}}
      onConfigureModel={() => {}}
      retry={() => {}}
    />,
  );
  assert.match(html, /settings-field-group/);
  assert.match(html, /Model sources/);
  assert.match(html, /OpenAI Responses · OpenAI Chat Completions/);
  assert.equal(html.match(/Manage model providers/g)?.length, 1);
  assert.match(html, /work · Native models only/);
  assert.match(html, /personal · Native models only/);
  assert.match(html, /Show native and compatible external models together \(default\)/);
  assert.match(html, /Turn this off to use compatible providers again/);
  assert.equal(html.match(/aria-checked="true"/g)?.length, 1);
  assert.equal(html.match(/aria-checked="false"/g)?.length, 1);
  assert.doesNotMatch(html, /unsupported|Add provider/);
  assert.ok(
    html.includes(
      'Native and compatible external models appear together by default. Both modes preserve your CLI sign-in, subscription, and defaults.',
    ),
  );
});

test('an old Gateway retains protocol information and navigation without policy controls', async (context) => {
  const { client } = await import('../../host/chat-client.js');
  const read = context.mock.method(client, 'runtimeModelPolicies', async () => {
    throw Error('not_found');
  });
  const html = renderToStaticMarkup(
    <policies.RuntimePolicySettings
      profiles={[profile]}
      policies={await policies.readRuntimePolicies()}
      error=""
      onSaved={() => {}}
      onConfigureModel={() => {}}
      retry={() => {}}
    />,
  );
  assert.match(html, /OpenAI Responses/);
  assert.match(html, /Manage model providers/);
  assert.doesNotMatch(html, /aria-checked|Native models only/);
  read.mock.mockImplementation(async () => {
    throw Error('forbidden');
  });
  await assert.rejects(policies.readRuntimePolicies(), /forbidden/);
});

test('discovery tokens are replaced per endpoint, deduplicated and invalidated on URL and auth changes', () => {
  const first = saved.endpoints[0]!;
  const second = { ...first, protocol: 'chat-completions' as const };
  let tokens = form.recordDiscovery(new Map(), first, 'initial');
  tokens = form.recordDiscovery(tokens, second, 'initial');
  assert.deepEqual(form.discoveryFields(tokens), { discoveryTokens: ['initial'] });
  tokens = form.recordDiscovery(tokens, first, 'latest');
  assert.deepEqual(form.discoveryFields(tokens), { discoveryTokens: ['latest', 'initial'] });
  for (const changed of [
    { ...first, baseUrl: first.baseUrl + '/next' },
    { ...first, authHeader: 'authorization' as const },
  ]) {
    const remaining = form.retainDiscoveryTokens(tokens, [changed, second]);
    assert.deepEqual(form.discoveryFields(remaining), { discoveryTokens: ['initial'] });
    assert.deepEqual(form.discoveryFields(form.retainDiscoveryTokens(remaining, [first])), {});
  }
  assert.deepEqual(form.discoveryFields(form.recordDiscovery(new Map(), first)), {});
});

test('memory skips unsupported account providers in both the account and Codex catalogs', async () => {
  const { memoryModelOptions } = await import('../memory/memory-settings.js');
  const calls: string[] = [];
  const accounts = [
    { id: 'denied', inferenceSupported: false },
    { id: 'allowed', inferenceSupported: true },
    { id: 'older' },
  ].map((a) => ({ ...a, name: a.id, runtimes: {} }));
  const catalog = await memoryModelOptions(
    {
      profiles: async () => [profile],
      modelProviders: async () => accounts,
      providerModels: async (id) => {
        calls.push(id);
        return [{ id: 'account', name: 'Account', source: 'custom' }];
      },
      models: async () =>
        accounts.map(({ id }) => ({
          id: 'via-profile',
          name: 'Profile',
          source: 'custom',
          accountProviderId: id,
        })),
    },
    async () => ({ legacy: false, items: [], providers: [] }),
  );
  assert.deepEqual(calls, ['allowed', 'older']);
  assert.deepEqual(
    catalog.options.map((o) => o.accountProviderId),
    ['allowed', 'older', 'allowed', 'older'],
  );
  assert.equal(catalog.incomplete, false);
});

test('setup keeps custom presets and only endpoints usable by the selected driver', async () => {
  const { compatiblePresets } = await import('./setup-model-button.js');
  const custom = { id: 'custom', name: 'Custom', endpoints: [] };
  const responses = saved.endpoints[0]!;
  const anthropic = {
    ...responses,
    protocol: 'anthropic-messages' as const,
    authHeader: 'authorization' as const,
  };
  const multi = {
    id: 'multi',
    name: 'Multi',
    endpoints: [anthropic, responses],
    preferredProtocol: anthropic.protocol,
  };
  const presets = [custom, multi, { id: 'other', name: 'Other', endpoints: [anthropic] }];
  assert.deepEqual(compatiblePresets(presets, ['responses'], 'codex'), [
    custom,
    { ...multi, endpoints: [responses], preferredProtocol: 'responses' },
  ]);
  assert.deepEqual(compatiblePresets(presets, ['anthropic-messages'], 'pi'), [custom]);
  assert.equal(compatiblePresets(presets, ['anthropic-messages'], 'claude-code').length, 3);
});

test('capacity abbreviates exact decimal and binary units without rounding', () => {
  for (const [value, expected] of [
    [131072, '128K'],
    [262144, '256K'],
    [1048576, '1M'],
    [128000, '128K'],
    [200000, '200K'],
    [1000000, '1M'],
    [32768, '32K'],
    [123456, (123456).toLocaleString()],
    [0, 'Unknown'],
    [undefined, 'Unknown'],
  ] as const)
    assert.equal(compatibility.capacity(value), expected);
});

test('summaries count installed compatible profiles and distinguish restrictions from locks', () => {
  const render = (profiles: ChatProfile[], provider = saved) =>
    renderToStaticMarkup(
      <ui.ProviderSettings
        providers={[provider]}
        presets={[]}
        profiles={profiles}
        onOpenRuntime={() => {}}
        onChanged={async () => {}}
      />,
    );
  const ready = ['codex', 'pi', 'opencode'].map((kind) => ({ ...profile, kind, profileId: kind }));
  const restricted = ready.map((p) => ({ ...p, externalProviderMode: 'native-only' as const }));
  const windows = [
    ...restricted,
    { ...profile, kind: 'antigravity', profileId: 'agy', modelProtocols: [] },
    ...Array.from({ length: 7 }, (_, i) => ({
      ...profile,
      profileId: 'offline' + i,
      availability: 'unavailable' as const,
    })),
  ];
  assert.equal(windows.length, 11);
  assert.match(render(windows), /All 3 compatible runtimes are set to native-only/);
  assert.match(render([ready[0]!, ...restricted.slice(1)]), /Available in Codex · 2 restricted/);
  assert.match(
    render([ready[0]!, { ...restricted[2]!, externalProviderModeLocked: true }]),
    /Available in Codex · OpenCode is locked by host/,
  );
  assert.match(render(ready), /Available in 3 runtimes/);
  assert.match(render(ready.slice(0, 2)), /Available in Codex, Pi/);
  assert.doesNotMatch(render(ready), /Runtime settings/);
  assert.match(
    render(restricted.map((p) => ({ ...p, externalProviderModeLocked: true }))),
    /External models are disabled by your host administrator.*View settings ↗/,
  );
  assert.match(render([]), /No compatible installed runtimes.*Runtime settings ↗/);
  const none = render(ready, {
    ...saved,
    models: saved.models.map((m) => ({ ...m, enabled: false })),
  });
  assert.match(none, /No enabled models/);
  assert.doesNotMatch(none, /Runtime settings/);
  const sameKind = [profile, profile, { ...restricted[0]!, profileId: 'other' }];
  const summary = compatibility.summarizeProviderCompatibility(saved, sameKind);
  assert.equal(summary.available.length, 1);
  assert.equal(summary.restricted.length, 1);
  assert.equal(summary.targetRuntimeKind, 'codex');
  assert.match(render(sameKind), /Available in Codex · 1 restricted/);
  assert.equal(
    compatibility.summarizeProviderCompatibility(saved, windows).targetRuntimeKind,
    undefined,
  );
});

test('disabled models contribute no protocols to provider compatibility', () => {
  const provider: ConfiguredModelProvider = {
    ...saved,
    endpoints: [...saved.endpoints, { protocol: 'gemini', baseUrl: 'https://example.org' }],
    models: [
      { ...saved.models[0]!, allowedProtocols: ['responses'] },
      { ...saved.models[0]!, id: 'off', enabled: false, allowedProtocols: ['gemini'] },
    ],
  };
  const profiles: ChatProfile[] = [
    profile,
    { ...profile, profileId: 'pi', kind: 'pi', modelProtocols: ['gemini'] },
  ];
  const result = compatibility.summarizeProviderCompatibility(provider, profiles);
  assert.deepEqual(
    result.available.map((m) => m.profile.profileId),
    ['work'],
  );
  assert.deepEqual(
    compatibility.modelCompatibility(provider, provider.models[1]!, profiles).available[0]
      ?.protocols,
    ['gemini'],
  );
});

test('expanded rows survive toggle and refresh, and details link to the restricted runtime', async (context) => {
  const { createRoot, document } = await import('./model-test-dom.js');
  const { act } = await import('react');
  const { client } = await import('../../host/chat-client.js');
  Object.assign(document.createElement('dialog').constructor.prototype, {
    showModal() {},
    close() {},
  });
  const root = createRoot(document.querySelector('#app')!);
  context.after(async () => {
    await act(async () => root.unmount());
  });
  const navigate = context.mock.fn();
  const save = context.mock.method(client, 'saveConfiguredModelProvider', async () => saved);
  const models = Array.from({ length: 5 }, (_, i) => ({
    ...saved.models[0]!,
    id: 'child' + i,
    model: 'upstream' + i,
    resolvedMetadata: resolveModelMetadata(
      i === 1
        ? { userOverride: { maxInputTokens: 128000 } }
        : {
            liveCatalog: { contextWindow: 131072, reasoningEfforts: ['low', 'high'] },
            userOverride: { maxOutputTokens: 4096 },
          },
    ),
  }));
  const profiles: ChatProfile[] = [
    profile,
    { ...profile, profileId: 'private', externalProviderMode: 'native-only' },
  ];
  const render = () =>
    act(async () =>
      root.render(
        <ui.ProviderSettings
          providers={[{ ...saved, models }]}
          presets={[]}
          profiles={profiles}
          onOpenRuntime={navigate}
          onChanged={async () => {}}
        />,
      ),
    );
  const click = async (selector: string) =>
    act(async () => {
      const node = document.querySelector<HTMLElement>(selector);
      assert.ok(node, selector);
      node.click();
    });
  await render();
  const rows = () => document.querySelectorAll('.provider-model');
  assert.equal(rows().length, 3);
  await click('.provider-expand');
  assert.equal(rows().length, 5);
  await click('.provider-model [aria-checked]');
  assert.equal(save.mock.callCount(), 1);
  models[0]!.enabled = false;
  await render();
  assert.equal(rows().length, 5);
  assert.match(rows()[0]!.textContent!, /upstream0/);
  await click('.provider-summary .provider-runtime-link');
  await click('.provider-model button[aria-haspopup]');
  const dialog = () => document.querySelector('dialog')!.textContent!;
  for (const label of [
    'upstream0',
    'API key saved',
    (131072).toLocaleString(),
    'Live',
    (4096).toLocaleString(),
    'User override',
    'low · high',
    'OpenAI Responses',
    'Codex · work',
    'Codex · private',
    'Native-only',
    'Available',
  ])
    assert.ok(dialog().includes(label), label);
  await click('dialog .provider-runtime-link');
  assert.deepEqual(
    navigate.mock.calls.map((call) => call.arguments),
    [['codex'], ['codex']],
  );
  await click('dialog header button');
  await click('.provider-model + .provider-model button[aria-haspopup]');
  assert.match(dialog(), /Context windowUnknown/);
  assert.ok(dialog().includes((128000).toLocaleString()));
  await click('dialog header button');
  await click('.provider-summary button');
  assert.equal(document.querySelectorAll('dialog tbody tr').length, 2);
  await click('dialog header button');
  const { initializeLanguage } = await import('../../i18n/locale.js');
  Object.assign(window, { localStorage: { getItem: () => 'zh-CN' } });
  initializeLanguage();
  await render();
  await click('.provider-model + .provider-model button[aria-haspopup]');
  assert.match(dialog(), /上下文窗口未知/);
  assert.match(dialog(), /最大输入 Token 数.*手动指定/);
  assert.match(dialog(), /执行器设置 ↗/);
  await click('dialog header button');
  Object.assign(window, { localStorage: { getItem: () => 'en' } });
  initializeLanguage();
  await click('.provider-expand');
  assert.equal(rows().length, 3);
});
