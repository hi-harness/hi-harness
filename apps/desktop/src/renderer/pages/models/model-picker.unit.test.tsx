import { parseHTML } from 'linkedom';
import { act, useState } from 'react';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExecutionSelectionPatch } from './model-picker.js';
import type { ChatProfile, RuntimeModel } from '@hi-harness/contracts';

// Radix and React Aria need browser globals before import. Linkedom handles real DOM events,
// while layout and media queries are outside the scope of these interaction tests.
const { window, document } = parseHTML('<html><body><div id="app"></div></body></html>');
const stub = () => {};
class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const globals: Record<string, unknown> = {
  screen: {},
  window,
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  getComputedStyle: (node: HTMLElement) =>
    new Proxy(node.style, { get: (style, key) => Reflect.get(style, key) ?? '' }),
  ResizeObserver: Observer,
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 1),
  cancelAnimationFrame: clearTimeout,
  matchMedia: () => ({
    matches: false,
    addListener: stub,
    removeListener: stub,
    addEventListener: stub,
    removeEventListener: stub,
  }),
  NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
  navigator: { platform: 'MacIntel', userAgent: 'node' },
  CSS: { escape: String, supports: () => false },
  localStorage: { getItem: () => 'en', setItem: stub },
};
for (const key of [
  'Window',
  'Document',
  'Node',
  'Element',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLButtonElement',
  'SVGElement',
  'MutationObserver',
  'CustomEvent',
  'Event',
  'DocumentFragment',
])
  globals[key] = Reflect.get(window, key);
for (const [key, value] of Object.entries(globals))
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
document.oninput = null;
const { createRoot } = await import('react-dom/client');
const { ModelPicker } = await import('./model-picker.js');
const { PermissionMenu } = await import('../chat/permission-menu.js');
const profiles: ChatProfile[] = ['codex', 'pi'].map((kind) => ({
  kind,
  profileId: kind,
  hostId: 'local',
  availability: 'ready',
}));
const models: RuntimeModel[] = Array.from({ length: 9 }, (_, i) => ({
  id: 'm' + i,
  name: 'Model ' + i,
  source: 'native',
  reasoningEfforts: ['low', 'high'],
}));
const catalogs = new Map([
  ['codex', { profileId: 'codex', loading: false, items: models }],
  [
    'pi',
    {
      profileId: 'pi',
      loading: false,
      items: [{ id: 'pi', name: 'Pi model', source: 'native' as const }],
    },
  ],
]);
const find = (selector: string) => {
  const item = document.querySelector<HTMLElement>(selector);
  assert.ok(item, selector);
  return item;
};
const click = (selector: string) =>
  act(async () => {
    find(selector).click();
  });
const key = (key: string, extra = {}) =>
  act(async () => {
    find('input').dispatchEvent(
      Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), {
        key,
        ...extra,
      }),
    );
  });
async function fixture(
  t: test.TestContext,
  scope: 'main' | 'history' | 'goal' = 'main',
  items = models,
  sidechatRuntimeIds?: string[],
) {
  const root = createRoot(find('#app'));
  t.after(async () => {
    await act(async () => root.unmount());
  });
  const calls: ExecutionSelectionPatch[] = [];
  const loads: string[] = [];
  function Harness() {
    const [active, setActive] = useState<ExecutionSelectionPatch>({
      profileId: 'codex',
      model: { id: 'm0', reasoningEffort: 'high' },
    });
    return (
      <ModelPicker
        profileId={active.profileId}
        kind={active.profileId}
        scope={scope}
        sidechatRuntimeIds={sidechatRuntimeIds}
        profiles={profiles}
        catalogs={new Map(catalogs).set('codex', { profileId: 'codex', loading: false, items })}
        selected={active.model ?? undefined}
        disabled={false}
        busy={false}
        label="pick"
        placeholder="choose"
        favorites={{ entries: [], toggle: stub }}
        loadProfiles={() => loads.push('profiles')}
        loadCatalog={(id) => loads.push(id)}
        onSelectExecution={(patch) => {
          calls.push(patch);
          if (patch.model) setActive(patch);
        }}
        onSettings={stub}
      />
    );
  }
  await act(async () => root.render(<Harness />));
  assert.deepEqual(loads, []);
  await click('.model-picker-trigger');
  return { loads, calls };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function newSidechat(t: test.TestContext, sources: ChatProfile[], overrides: object) {
  t.mock.method(globalThis, 'BroadcastChannel', EventTarget);
  const { NewSidechatPage } = await import('../chat/new-sidechat-page.js');
  const { createNavigationIntentGuard } = await import('../chat/conversation-search.js');
  const root = createRoot(find('#app'));
  t.after(async () => {
    await act(async () => root.unmount());
  });
  const calls: string[] = [];
  const client = {
    profiles: async () => sources,
    models: async () => models,
    createHistoryDraft: async (id: string) => {
      calls.push('draft:' + id);
      return { conversationId: id };
    },
    selectRuntime: async (_: string, patch: ExecutionSelectionPatch) => {
      calls.push('select:' + patch.profileId);
    },
    send: async (id: string) => calls.push('send:' + id),
    ...overrides,
  } as unknown as React.ComponentProps<typeof NewSidechatPage>['client'];
  await act(async () =>
    root.render(
      <NewSidechatPage
        client={client}
        navigationGuard={createNavigationIntentGuard()}
        scopeKey="test"
        agentName="Test"
        sources={sources}
        harnessRevision={0}
        modelSettingsRevision={0}
        onCreated={stub}
        onClearProject={stub}
        onOpenSettings={(page) => calls.push('settings:' + page)}
      />,
    ),
  );
  const input = find('textarea');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(
      input,
      'first message',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const submit = () =>
    act(async () => {
      input.dispatchEvent(
        Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key: 'Enter' }),
      );
      find('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
  return { calls, submit, send: find('button.send') as HTMLButtonElement };
}

for (const writable of [true, false]) {
  test('OpenClaw with no models.list requires a writable gateway: ' + writable, async (t) => {
    const gateway = { ...profiles[0]!, kind: 'openclaw', profileId: 'gateway' };
    const { calls, submit, send } = await newSidechat(t, [gateway], {
      profiles: async (kind: string, view: boolean | string, id: string) => {
        if (view === 'selection') return [gateway];
        assert.deepEqual([kind, view, id], ['openclaw', true, 'gateway']);
        return [
          {
            ...gateway,
            capabilities: {
              supportsTurnStart: writable,
              actions: {
                createConversation: { available: writable },
                continueConversation: { available: true },
              },
            },
          },
        ];
      },
      models: async () => (writable ? [] : models),
    });
    assert.equal(send.disabled, !writable);
    if (writable) {
      assert.match(find('.model-picker-trigger').textContent!, /OpenClaw gateway default/);
      await click('.model-picker-trigger');
      await click('.model-picker-choice');
    }
    await submit();
    assert.deepEqual(calls, writable ? ['draft:gateway', 'send:gateway'] : []);
  });
}

test('an unverified Antigravity-only catalog hides the shortcut and keeps setup and retry available', async (t) => {
  const { saveDesktopLanguage } = await import('../../i18n/locale.js');
  let verified = false;
  const { calls, send } = await newSidechat(
    t,
    [{ ...profiles[0]!, kind: 'antigravity', profileId: 'agy' }],
    {
      sidechatModels: async () => ({ models, unverified: !verified }),
    },
  );
  assert.equal(send.disabled, true);
  assert.ok(!document.querySelector('.model-picker-trigger img[src*="antigravity"]'));
  await click('.model-picker-trigger');
  assert.ok(!document.querySelector('[data-kind="antigravity"]'));
  assert.ok(!document.querySelector('.model-picker-choice'));
  await click('.model-picker-add button');
  assert.deepEqual(calls, ['settings:runtime']);
  await click('.model-picker-trigger');
  const retry = find('.model-picker-footer button:last-child');
  assert.equal(retry.textContent, 'Recheck Antigravity');
  try {
    await act(async () => saveDesktopLanguage('zh-CN'));
    assert.equal(retry.textContent, '重新检查 Antigravity');
    verified = true;
    await act(async () => retry.click());
    assert.ok(find('[data-kind="antigravity"]'));
    assert.equal(send.disabled, false);
    assert.equal((find('textarea') as HTMLTextAreaElement).value, 'first message');
  } finally {
    await act(async () => saveDesktopLanguage('en'));
  }
});

test('managed Codex becomes usable on the same page while Antigravity is signed out', async (t) => {
  const codex = { ...profiles[0]!, desktopDefaultConnection: true as const };
  const connection = deferred<ChatProfile>();
  const { calls, submit, send } = await newSidechat(
    t,
    [
      { ...codex, availability: 'unavailable', recovering: true },
      { ...profiles[0]!, kind: 'antigravity', profileId: 'antigravity' },
    ],
    {
      startDesktopDefault: () => connection.promise,
      sidechatModels: async () => ({ models: [], loginRequired: true }),
    },
  );
  assert.equal(send.disabled, true);
  await act(async () => connection.resolve(codex));
  assert.ok(!document.querySelector('.new-sidechat-notice'));
  assert.equal(send.disabled, false);
  await submit();
  assert.deepEqual(calls, ['draft:codex', 'select:codex', 'send:codex']);
});

for (const step of ['draft', 'select']) {
  test('OpenCode connecting during Codex ' + step + ' does not cancel the send', async (t) => {
    const connection = deferred<{ profileId: string }>();
    const hold = deferred<void>();
    const progress: string[] = [];
    const { calls, submit } = await newSidechat(t, [profiles[0]!], {
      harnessInstallations: async () => ({ codex: true, opencode: true }),
      connectHarness: () => connection.promise,
      models: async (id: string) => {
        progress.push('models:' + id);
        return models;
      },
      createHistoryDraft: async (id: string) => {
        progress.push('draft:' + id);
        if (step === 'draft') await hold.promise;
        return { conversationId: id };
      },
      selectRuntime: async (_: string, patch: ExecutionSelectionPatch) => {
        progress.push('select:' + patch.profileId);
        if (step === 'select') await hold.promise;
      },
    });
    await click('.model-picker-trigger');
    await click('[aria-label="OpenCode"]');
    await submit();
    assert.equal(progress.at(-1), step + ':codex');
    await act(async () => connection.resolve({ profileId: 'opencode-local' }));
    assert.ok(progress.includes('models:opencode-local'));
    await act(async () => hold.resolve());
    assert.deepEqual(
      progress.filter((item) => !item.startsWith('models:')),
      ['draft:codex', 'select:codex'],
    );
    assert.deepEqual(calls, ['send:codex']);
  });
}

test('new side chats wait for usable Antigravity models without displacing Codex', async (t) => {
  t.mock.method(globalThis, 'BroadcastChannel', EventTarget);
  t.mock.method(localStorage, 'getItem', (key: string) =>
    key === 'hh.runtimeCatalog:test:antigravity' ? JSON.stringify(models) : null,
  );
  const { NewSidechatPage } = await import('../chat/new-sidechat-page.js');
  const { createNavigationIntentGuard } = await import('../chat/conversation-search.js');
  const root = createRoot(find('#app'));
  t.after(async () => {
    await act(async () => root.unmount());
  });
  const sources = ['antigravity', 'codex'].map((kind) => ({
    kind,
    profileId: kind,
    availability: 'ready' as const,
    hostId: 'local',
  }));
  let resolve!: (items: RuntimeModel[]) => void;
  const pending = new Promise<RuntimeModel[]>((done) => {
    resolve = done;
  });
  let catalog = () => pending;
  let loginRequired = false;
  const drafts: string[] = [];
  const receipts: string[] = [];
  let codex = async () => models;
  let loseReceipt = true;
  const calls: string[] = [];
  let releaseDraft: () => void = () => {};
  const holdDraft = new Promise<void>((done) => {
    releaseDraft = done;
  });
  const client = {
    profiles: async () =>
      sources.map((p) => (p.kind === 'codex' ? { ...p, availability: 'unavailable' } : p)),
    models: async () => codex(),
    sidechatModels: async () => ({ models: await catalog(), loginRequired }),
    createHistoryDraft: async (id: string, key: string) => {
      drafts.push(key);
      calls.push('draft:' + id);
      await holdDraft;
      return { conversationId: 'draft' };
    },
    selectRuntime: async (_: string, patch: ExecutionSelectionPatch) => {
      calls.push('select:' + patch.profileId);
    },
    send: async (_: string, _text: string, key: string) => {
      receipts.push(key);
      calls.push('send');
      if (loseReceipt) throw new Error('Lost receipt');
    },
  } as unknown as React.ComponentProps<typeof NewSidechatPage>['client'];
  const render = (revision: number) =>
    act(async () =>
      root.render(
        <NewSidechatPage
          client={client}
          navigationGuard={createNavigationIntentGuard()}
          scopeKey="test"
          agentName="Test"
          sources={sources}
          harnessRevision={revision}
          modelSettingsRevision={0}
          onCreated={stub}
          onClearProject={stub}
          onOpenSettings={stub}
        />,
      ),
    );
  await render(0);
  const trigger = find('.model-picker-trigger');
  assert.ok(trigger.querySelector('img[src*="codex"]'));
  await click('.model-picker-trigger');
  const tab = '[aria-label="Antigravity"]';
  assert.ok(!document.querySelector(tab));
  assert.ok(find('.model-picker-rail .model-picker-add button'));
  await act(async () => resolve([{ ...models[0]!, available: false }]));
  assert.ok(!document.querySelector(tab));
  catalog = async () => {
    throw new Error('login required');
  };
  await click('.model-picker-footer button:last-child');
  assert.ok(!document.querySelector(tab));
  assert.ok(trigger.querySelector('img[src*="codex"]'));
  catalog = async () => models;
  await click('.model-picker-footer button:last-child');
  assert.ok(document.querySelector(tab));
  assert.ok(trigger.querySelector('img[src*="codex"]'));
  let finishCodex!: (items: RuntimeModel[]) => void;
  codex = () =>
    new Promise((done) => {
      finishCodex = done;
    });
  await render(2);
  assert.ok(trigger.querySelector('img[src*="codex"]'));
  await click(tab);
  await click('.model-picker-choice');
  assert.ok(trigger.querySelector('img[src*="antigravity"]'));
  await act(async () => finishCodex(models));
  codex = async () => models;
  assert.ok(trigger.querySelector('img[src*="antigravity"]'));
  const input = find('textarea') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(
      input,
      'keep my selection',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const send = find('button.send') as HTMLButtonElement;
  assert.equal(send.disabled, false);
  catalog = () =>
    new Promise<RuntimeModel[]>((done) => {
      resolve = done;
    });
  await render(3);
  assert.equal(send.disabled, true);
  assert.ok(trigger.querySelector('img[src*="antigravity"]'));
  const submit = () =>
    find('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  const enter = () =>
    input.dispatchEvent(
      Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key: 'Enter' }),
    );
  await act(async () => {
    enter();
    submit();
  });
  assert.deepEqual(calls, []);
  loginRequired = true;
  catalog = async () => [];
  await render(4);
  await act(async () => resolve(models));
  assert.equal(send.disabled, true);
  assert.match(find('.new-sidechat-notice').textContent!, /agy acp --login/);
  assert.equal(input.value, 'keep my selection');
  loginRequired = false;
  catalog = async () => models;
  await click('.new-sidechat-notice button');
  assert.equal(send.disabled, false);
  catalog = async () => [];
  await act(async () => {
    enter();
    submit();
  });
  assert.deepEqual(calls, []);
  assert.equal(send.disabled, true);
  catalog = async () => models;
  await render(5);
  await act(async () => {
    submit();
    submit();
  });
  assert.deepEqual(calls, ['draft:antigravity']);
  await render(6);
  await act(async () => releaseDraft());
  assert.deepEqual(calls, ['draft:antigravity']);
  await act(async () => {
    submit();
    submit();
  });
  assert.deepEqual(calls, ['draft:antigravity', 'draft:antigravity', 'select:antigravity', 'send']);
  loseReceipt = false;
  if (!document.querySelector('.model-picker-choice')) await click('.model-picker-trigger');
  await click('.model-picker-choice');
  await act(async () => {
    submit();
  });
  assert.equal(receipts.length, 2);
  assert.equal(new Set(receipts).size, 1);
  assert.equal(new Set(drafts).size, 1);
  assert.ok(trigger.querySelector('img[src*="antigravity"]'));
});

test('new side chats probe unmanaged Codex, skip failed connections and invalidate a removed effort', async (t) => {
  t.mock.method(globalThis, 'BroadcastChannel', EventTarget);
  const { NewSidechatPage } = await import('../chat/new-sidechat-page.js');
  const { createNavigationIntentGuard } = await import('../chat/conversation-search.js');
  const root = createRoot(find('#app'));
  t.after(async () => {
    await act(async () => root.unmount());
  });
  const sources = [
    { kind: 'codex', profileId: 'codex', hostId: 'local', availability: 'unavailable' as const },
  ];
  let managed = true;
  let items = [{ ...models[0]!, configurationId: 'local', defaultReasoningEffort: 'high' }];
  const probes: string[] = [];
  const drafts: string[] = [];
  const messages: string[] = [];
  const client = {
    profiles: async () => sources.map((p) => ({ ...p, desktopDefaultConnection: managed })),
    models: async (id: string) => {
      probes.push(id);
      return items;
    },
    createHistoryDraft: async (_: string, key: string) => {
      drafts.push(key);
      return { conversationId: 'retry' };
    },
    selectRuntime: async () => {},
    send: async (_: string, _text: string, key: string) => {
      messages.push(key);
      throw new Error('Lost receipt');
    },
  } as unknown as React.ComponentProps<typeof NewSidechatPage>['client'];
  const render = (revision: number) =>
    act(async () =>
      root.render(
        <NewSidechatPage
          client={client}
          navigationGuard={createNavigationIntentGuard()}
          scopeKey="local"
          agentName="Test"
          sources={sources}
          harnessRevision={revision}
          modelSettingsRevision={0}
          onCreated={stub}
          onClearProject={stub}
          onOpenSettings={stub}
        />,
      ),
    );
  await render(0);
  assert.match(find('.new-sidechat-notice').textContent!, /No runtime/);
  assert.deepEqual(probes, []);
  managed = false;
  await render(1);
  assert.deepEqual(probes, ['codex']);
  const input = find('textarea') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(
      input,
      'keep',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const send = find('button.send') as HTMLButtonElement;
  assert.equal(send.disabled, false);
  const submit = () =>
    act(async () => {
      find('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
  await submit();
  await click('.model-picker-trigger');
  await click('.model-picker-choice');
  await submit();
  const edit = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(
        input,
        value,
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  await edit('keep ');
  await submit();
  assert.equal(messages.length, 3);
  assert.equal(new Set(messages).size, 1);
  assert.equal(new Set(drafts).size, 1);
  await edit('updated');
  await submit();
  assert.equal(new Set(messages).size, 2);
  assert.equal(new Set(drafts).size, 2);
  items = [{ ...items[0]!, reasoningEfforts: ['low'] }];
  await render(2);
  assert.equal(send.disabled, true);
  items = [{ ...items[0]!, id: 'replaced', reasoningEfforts: ['high'] }];
  await render(3);
  assert.equal(send.disabled, true);
  await act(async () => {
    find('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.equal(drafts.length, 4);
  assert.equal(input.value, 'updated');
  assert.deepEqual(probes, ['codex', 'codex', 'codex']);
});

test('trigger shows icon and effort, browsing only loads until a model is chosen', async (t) => {
  const { loads, calls } = await fixture(t);
  const trigger = find('.model-picker-trigger');
  assert.match(trigger.textContent!, /Model 0.*High/);
  assert.ok(trigger.querySelector('img[src*="codex"]'));
  assert.equal(trigger.querySelector('[data-icon="shield-alert"]'), null);
  assert.equal(find('.model-picker-choice').getAttribute('data-ui-tooltip'), null);
  assert.deepEqual(loads, ['profiles', 'codex']);
  await click('[aria-label="Pi"]');
  assert.equal(loads.at(-1), 'pi');
  assert.match(find('.model-picker-levels').textContent!, /Fixed level.*No thinking levels/);
  assert.equal(document.querySelector('.model-picker-levels .model-picker-heading small'), null);
  assert.deepEqual(calls, []);
  await click('.model-picker-choice');
  assert.deepEqual(calls, [{ profileId: 'pi', model: { id: 'pi' } }]);
  assert.equal(find('.model-picker-trigger'), trigger);
  assert.match(trigger.textContent!, /Pi model/);
  assert.ok(find('.model-picker-panel .model-picker-fixed'));
});
test('Goal supports effort updates, visible keyboard shortcuts, and decoupled footer', async (t) => {
  const { calls } = await fixture(t, 'goal');
  await click('.model-picker-level');
  assert.deepEqual(calls, [{ profileId: 'codex', model: { id: 'm0', reasoningEffort: 'low' } }]);
  assert.equal(document.querySelector('.model-picker-footer button[aria-haspopup]'), null);
  await click('.model-picker-more');
  await key('9', { metaKey: true });
  assert.deepEqual(calls[1], { profileId: 'codex', model: { id: 'm8', reasoningEffort: 'low' } });
  assert.ok(find('.model-picker-panel'));
  await key('1', { ctrlKey: true });
  assert.deepEqual(calls[2], { profileId: 'codex', model: { id: 'm0', reasoningEffort: 'low' } });
});
test('Managed sidechat selects a model on another runtime in place', async (t) => {
  const { calls } = await fixture(t, 'history', models, ['codex', 'pi']);
  await click('[aria-label="Pi"]');
  assert.deepEqual(calls, []);
  await click('.model-picker-choice');
  assert.deepEqual(calls, [{ profileId: 'pi', model: { id: 'pi' } }]);
  assert.ok(find('.model-picker-panel'));
});
test('History locks other profiles, Escape clears search before dismissing', async (t) => {
  const { calls } = await fixture(t, 'history');
  const pi = find('[aria-label="Pi"]');
  assert.ok(pi.hasAttribute('disabled'));
  assert.match(pi.getAttribute('aria-description')!, /cannot switch/);
  const input = find('input');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      'no-such-model',
    );
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  assert.match(document.body.textContent!, /No matching models/);
  await key('Escape');
  assert.ok(find('.model-picker-choice'));
  await key('Escape');
  assert.equal(document.querySelector('.model-picker-panel'), null);
  assert.deepEqual(calls, []);
});

test('sources expand independently and metadata distinguishes custom, company and disabled models', async (t) => {
  const extras = Array.from({ length: 4 }, (_, i) => [
    {
      source: 'custom' as const,
      id: 'c' + i,
      name: 'Company ' + i,
      catalogSource: { id: 'COMPANY' },
      consumptionLabel: '2x',
    },
    {
      source: 'custom' as const,
      id: 's' + i,
      name: 'Service ' + i,
      vendor: 'deepseek.com',
      available: i !== 1,
      unavailableReason: 'No quota',
    },
  ]).flat();
  await fixture(t, 'main', [...models, ...extras]);
  const counts = () =>
    [...document.querySelectorAll('.model-picker-list section')].map(
      (s) => s.querySelectorAll('.model-picker-row').length,
    );
  assert.deepEqual(counts(), [3, 2, 2]);
  assert.equal(document.querySelectorAll('.model-picker-heading .model-picker-more').length, 3);
  await click('.model-picker-more');
  assert.deepEqual(counts(), [9, 2, 2]);
  await click('.model-picker-more');
  const company = find('.model-picker-choice [data-icon="company"]').parentElement!;
  assert.match(company.textContent!, /2x/);
  const custom = find('.model-picker-choice [data-icon="chip"]').parentElement!;
  assert.equal(custom.querySelector('img'), null);
  assert.equal(custom.querySelector('small')?.textContent, 'deepseek.com');
  const off = find('.model-picker-choice[disabled]');
  assert.match(off.textContent!, /No quota/);
  assert.equal(off.getAttribute('data-ui-tooltip'), 'No quota');
  assert.equal(custom.getAttribute('data-ui-tooltip'), null);
  assert.equal(off.parentElement!.querySelector('kbd'), null);
  await act(async () => custom.click());
  assert.ok(find('.model-picker-trigger [data-icon="chip"]'));
  assert.match(find('.model-picker-levels').textContent!, /Fixed level/);
});
test('model click stays open and a preview level commits model and effort together', async (t) => {
  const { calls } = await fixture(t);
  const rows = [...document.querySelectorAll<HTMLElement>('.model-picker-choice')];
  await act(async () => rows[1]!.click());
  assert.match(find('.model-picker-trigger').textContent!, /Model 1.*High/);
  assert.equal(document.querySelector('.model-picker-levels .model-picker-heading small'), null);
  await act(async () => {
    rows[2]!.dispatchEvent(new window.Event('pointerover', { bubbles: true }));
  });
  assert.equal(rows[2]!.parentElement!.getAttribute('data-preview'), 'true');
  assert.equal(calls.length, 1);
  await click('.model-picker-level');
  assert.deepEqual(calls[1], { profileId: 'codex', model: { id: 'm2', reasoningEffort: 'low' } });
  assert.match(find('.model-picker-trigger').textContent!, /Model 2.*Low/);
  assert.equal(rows[2]!.parentElement!.getAttribute('data-selected'), 'true');
  // Focusing a Thinking Level and then hovering another model must keep focus inside the popover.
  const level = find('.model-picker-level');
  const searchInput = find('input');
  let searchFocused = false;
  searchInput.addEventListener('focus', () => {
    searchFocused = true;
  });
  Object.defineProperty(document, 'activeElement', { configurable: true, value: level });
  try {
    await act(async () => {
      rows[1]!.dispatchEvent(new window.Event('pointerover', { bubbles: true }));
    });
  } finally {
    delete (document as unknown as { activeElement?: unknown }).activeElement;
  }
  assert.equal(searchFocused, true);
  await key('2', { ctrlKey: true });
  assert.deepEqual(calls[2], { profileId: 'codex', model: { id: 'm1', reasoningEffort: 'low' } });
});
test('standalone PermissionMenu arrows wrap and Home and End focus the endpoints', async (t) => {
  const root = createRoot(find('#app'));
  t.after(async () => {
    await act(async () => root.unmount());
  });
  await act(async () =>
    root.render(
      <PermissionMenu
        label="Permission"
        icon="shield"
        danger={false}
        busy={false}
        disabled={false}
        onOpen={stub}
      >
        {(close) =>
          (['ask', 'auto', 'full'] as const).map((level) => (
            <button
              key={level}
              type="button"
              role="menuitemradio"
              aria-checked={level === 'ask'}
              className={level === 'full' ? 'danger' : ''}
              onClick={close}
            >
              {level}
            </button>
          ))
        }
      </PermissionMenu>,
    ),
  );
  await click('.permission-trigger');
  await new Promise((resolve) => setTimeout(resolve, 10));
  const items = [...document.querySelectorAll<HTMLButtonElement>('[role=menuitemradio]')];
  let focused = 0;
  items.forEach((item, index) =>
    item.addEventListener('focus', () => {
      focused = index;
    }),
  );
  for (const [key, index] of [
    ['ArrowDown', 1],
    ['End', 2],
    ['ArrowDown', 0],
    ['ArrowUp', 2],
    ['Home', 0],
  ] as const) {
    await act(async () => {
      items[focused]!.dispatchEvent(
        Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key }),
      );
    });
    assert.equal(focused, index);
  }
});

test('a diagonal path across other rows preserves the intended preview until the inspector', async (t) => {
  await fixture(t);
  const rows = [...document.querySelectorAll<HTMLElement>('.model-picker-choice')];
  const inspector = find('.model-picker-levels');
  Object.defineProperty(inspector, 'getBoundingClientRect', {
    value: () => ({ top: 0, bottom: 384, left: 376 }),
  });
  const point = (index: number, clientX: number, clientY: number) =>
    act(async () => {
      rows[index]!.dispatchEvent(
        Object.assign(new window.Event('pointermove', { bubbles: true }), {
          clientX,
          clientY,
          pointerType: 'mouse',
        }),
      );
    });
  await point(4, 100, 234);
  await point(3, 175, 198);
  await point(2, 250, 162);
  assert.equal(rows[4]!.parentElement!.getAttribute('data-preview'), 'true');
  await act(async () => {
    rows[2]!.dispatchEvent(
      Object.assign(new window.Event('pointerout', { bubbles: true }), {
        relatedTarget: inspector,
      }),
    );
  });
  await new Promise((resolve) => setTimeout(resolve, 230));
  assert.equal(rows[4]!.parentElement!.getAttribute('data-preview'), 'true');
  await point(2, 100, 162);
  assert.equal(rows[2]!.parentElement!.getAttribute('data-preview'), 'true');
});
