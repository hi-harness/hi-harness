import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { hhTheme, type HhTheme } from '@hi-harness/design-tokens';
import { packSkin, readPackage } from './archive.js';
import {
  singleMode,
  withWallpaper,
  resolveTheme,
  themeResources,
  standard,
  themeSchema,
} from './theme.js';

test('skin overrides are scoped to their own mode and never mutate the base', () => {
  const skin = themeSchema.parse({
    ...standard,
    id: 'test',
    light: { colors: { userBubble: '#eefaff' } },
    dark: { colors: { background: '#002233' } },
    shape: { messageRadius: 0 },
  });
  const light = resolveTheme(skin, 'light');
  assert.equal(light.colors.user, '#eefaff');
  assert.equal(light.metrics['hh-message-radius'], '0px');
  const dark = resolveTheme(skin, 'dark');
  assert.equal(dark.colors['app-dark'], '#002233');
  assert.equal(dark.colors.user, hhTheme.colors.user);
  assert.deepEqual(resolveTheme(standard, 'light'), hhTheme);
});
test('shared assets are counted once and only bounded local styles are accepted', () => {
  const image = 'assets/ocean.webp';
  const variant = { backgrounds: { chat: { image } } };
  assert.deepEqual(
    [...themeResources(themeSchema.parse({ ...standard, light: variant, dark: variant }))],
    [image],
  );
  for (const invalid of [
    { preview: '../file.png' },
    { preview: 'https://example.org/picture.png' },
    { light: { colors: { accent: 'url(external)' } } },
    { shape: { messageRadius: -1 } },
    { dark: { backgrounds: { chat: { image, blur: 99 } } } },
    { script: 'alert(1)' },
    { contractVersion: 2 },
  ])
    assert.equal(themeSchema.safeParse({ ...standard, ...invalid }).success, false);
});

test('mode choices are determined by the declared palettes, independent of plugin ID', () => {
  assert.equal(singleMode({ light: {}, dark: {} }), undefined);
  assert.equal(singleMode({}), undefined);
  assert.equal(singleMode({ light: {} }), 'light');
  assert.equal(singleMode({ dark: {} }), 'dark');
});

test('adding a wallpaper preserves all supported modes through export and import', async () => {
  const chat = { image: 'assets/cloud.webp' };
  const changed = withWallpaper(standard, 'light', chat);
  assert.equal(singleMode(changed), undefined);
  assert.deepEqual(changed.dark, {});
  assert.equal(standard.light, undefined);
  assert.equal(singleMode(withWallpaper({ ...standard, light: {} }, 'light', chat)), 'light');
  const theme = withWallpaper(changed, 'light', null);
  const colors = { accent: 'blue', mainChatCardColor: '#EDF4FC' } as const;
  const bytes = await packSkin({ theme: { ...theme, appearance: colors }, files: {} });
  const restored = await readPackage(new File([bytes], 'theme.zip'));
  assert.deepEqual(restored.theme.appearance, colors);
  assert.equal(restored.theme.light?.backgrounds?.chat, null);
  assert.equal(singleMode(restored.theme), undefined);
  assert.equal(theme.appearance, undefined);
});

test('failed personalization rolls back without reverting a concurrent mode change', async () => {
  const { personalize, selected, selectedMode } = await import('./desktop-theme.js');
  const { updateAppearance, appearance } = await import('./preferences.js');
  const previous = appearance();
  const base = selected();
  const globals = {
    window: new EventTarget(),
    document: new EventTarget(),
    localStorage: { setItem() {} },
  };
  const old = Object.getOwnPropertyDescriptors(globalThis);
  try {
    for (const [key, value] of Object.entries(globals))
      Object.defineProperty(globalThis, key, { value, configurable: true });
    const pending = personalize({
      ...base,
      source: base,
      theme: { ...base.theme, appearance: { accent: 'red', mainChatCardColor: 'default' } },
    });
    assert.equal(selected().theme.appearance?.accent, 'red');
    updateAppearance({ mode: 'dark' });
    await assert.rejects(pending, /theme_unavailable/);
    assert.equal(selected(), base);
    assert.equal(selectedMode(), 'dark');
  } finally {
    updateAppearance(previous);
    for (const key of Object.keys(globals)) {
      const descriptor = old[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('animated and static wallpapers share one image field and deduplicate across surfaces', () => {
  for (const image of ['assets/rain.webp', 'assets/rain.gif', 'assets/cloud.png']) {
    const light = { backgrounds: { chat: { image }, sidebar: { image } } };
    const theme = themeSchema.parse({ ...standard, light, dark: light });
    assert.deepEqual([...themeResources(theme)], [image]);
    const changed = withWallpaper(theme, 'light', { image: 'assets/new.webp' });
    assert.deepEqual([...themeResources(changed)], ['assets/new.webp', image]);
  }
});

test('custom wallpaper never overwrites shared assets in a reimported theme', async () => {
  const { customWallpaper } = await import('./catalog.js');
  const path = 'assets/custom-light.webp';
  const original = new Blob(['original'], { type: 'image/webp' });
  const image = new Blob(['new'], { type: 'image/webp' });
  const shared = { image: path };
  const theme = themeSchema.parse({
    ...standard,
    light: { backgrounds: { chat: shared, sidebar: shared } },
    dark: { backgrounds: { chat: shared } },
  });
  const skin = customWallpaper({ theme, files: { [path]: original } }, 'light', image);
  const next = skin.theme.light!.backgrounds!.chat!.image;
  assert.notEqual(next, path);
  assert.equal(skin.files[next], image);
  assert.equal(skin.files[path], original);
  assert.equal(skin.theme.dark?.backgrounds?.chat?.image, path);
  const restored = withWallpaper(skin.theme, 'light', shared);
  assert.deepEqual([...themeResources(restored)], [path]);
  assert.equal(skin.files[restored.light!.backgrounds!.chat!.image], original);
});

test('removal confirmation is valid only for the exact selected package', async () => {
  const { removeSkin } = await import('./catalog.js');
  const item = { manifest: standard, contentDigest: 'a'.repeat(64), builtin: false };
  await assert.rejects(removeSkin(item, undefined), /theme_changed/);
  await assert.rejects(
    removeSkin(item, { ...item, manifest: { ...standard, id: 'other' } }),
    /theme_changed/,
  );
  await assert.rejects(
    removeSkin(item, { ...item, contentDigest: 'b'.repeat(64) }),
    /theme_changed/,
  );
  const builtin = { ...item, builtin: true };
  await assert.rejects(removeSkin(builtin, builtin), /reserved_theme/);
});

test('catalog notifications do not reapply colors and local writes refresh once', async () => {
  const { connectThemes, changeTheme } = await import('./desktop-theme.js');
  const old = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const doc = new EventTarget();
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true });
  let renders = 0,
    reads = 0;
  doc.addEventListener('hh-theme-change', () => renders++);
  let notify = () => {};
  const stop = connectThemes({
    client: {
      themes: async () => {
        reads++;
        return { items: [], currentId: 'official-default' };
      },
    },
    subscribeThemeChanges: (listener: () => void) => {
      notify = listener;
      return () => {};
    },
    runtimeConnection: { subscribe: () => () => {} },
  } as unknown as Parameters<typeof connectThemes>[0]);
  try {
    await Promise.resolve();
    await changeTheme(async () => {
      notify();
    });
    assert.equal(reads, 2);
    assert.equal(renders, 0);
  } finally {
    stop();
    if (old) Object.defineProperty(globalThis, 'document', old);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('themeImageType rejects short RIFFWEBP buffers and mainChatColorStyle handles uppercase hex', async () => {
  const { themeImageType } = await import('@hi-harness/contracts');
  const { mainChatColorStyle } = await import('../../pages/settings/main-chat-appearance.js');
  assert.equal(themeImageType(new TextEncoder().encode('RIFFWEBP')), undefined);
  const style = mainChatColorStyle('#EDF4FC') as Record<string, string>;
  assert.equal(style['--main-chat-color-light'], '#edf4fc');
  assert.equal(style['--main-chat-color-dark'], '#27364a');
});

test('transferArchive extracts Gateway ApiErrorFilter codes and dispatches session expiration', async () => {
  const { transferArchive } = await import('../../host/asset-archive.js');
  const old = Object.getOwnPropertyDescriptors(globalThis);
  const win = new EventTarget();
  let expired = 0;
  win.addEventListener('hh-session-expired', () => expired++);
  try {
    Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
    Object.defineProperty(globalThis, 'fetch', {
      value: async () =>
        new Response(JSON.stringify({ error: { code: 'unauthenticated', message: 'Expired' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      configurable: true,
    });
    await assert.rejects(transferArchive('theme', 'import', new Uint8Array([1]), 'none'), {
      message: 'unauthenticated',
    });
    assert.equal(expired, 1);

    Object.defineProperty(globalThis, 'fetch', {
      value: async () =>
        new Response(JSON.stringify({ error: { code: 'too_large', message: 'Too large' } }), {
          status: 413,
          headers: { 'content-type': 'application/json' },
        }),
      configurable: true,
    });
    await assert.rejects(transferArchive('theme', 'import', new Uint8Array([1]), 'none'), {
      message: 'too_large',
    });
    assert.equal(expired, 1);
  } finally {
    for (const key of ['window', 'fetch']) {
      const descriptor = old[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('export includes ZIP overhead and reports the exact excess before reading large images', async () => {
  const { themeZipMaxBytes } = await import('@hi-harness/contracts');
  const { ThemeSizeError } = await import('./catalog.js');
  const image = 'assets/wall.webp';
  const theme = withWallpaper(standard, 'light', { image });
  const pack = (blob: Blob) => packSkin({ theme, files: { [image]: blob } });
  const small = await pack(new Blob(['a']));
  const overhead = small.length - 1;
  const oversized = new Blob([new Uint8Array(themeZipMaxBytes - overhead + 1)]);
  oversized.arrayBuffer = async () => assert.fail('oversized file should not be read');
  await assert.rejects(
    pack(oversized),
    (error) => error instanceof ThemeSizeError && error.excess === 1,
  );
});

test('range and color inputs preview locally and commit only the final value', async (t) => {
  const { commitInput } = await import('../../ui/commit-input.js');
  const { previewWallpaper } = await import('./desktop-theme.js');
  const doc = new EventTarget();
  const css: string[][] = [];
  const old = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: Object.assign(doc, {
      documentElement: { style: { setProperty: (...args: string[]) => css.push(args) } },
    }),
  });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'document', old);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  doc.addEventListener('hh-theme-change', () => assert.fail('unexpected global theme change'));
  const field = Object.assign(new EventTarget(), { value: '' }) as HTMLInputElement;
  const saved: string[] = [];
  const detach = commitInput((input) => saved.push(input.value))(field);
  field.addEventListener('input', () => previewWallpaper('opacity', Number(field.value)));
  for (let i = 0; i < 20; i++) {
    field.value = String(i);
    field.dispatchEvent(new Event('input'));
  }
  assert.equal(css.length, 20);
  assert.deepEqual(css.at(-1), ['--skin-chat-opacity', '0.19']);
  assert.deepEqual(saved, []);
  field.dispatchEvent(new Event('change'));
  detach?.();
  field.dispatchEvent(new Event('change'));
  assert.deepEqual(saved, ['19']);
  previewWallpaper('blur', 3);
  assert.deepEqual(css.at(-1), ['--skin-chat-filter', 'blur(3px)']);
});

test('changing wallpaper leaves the other mode and appearance intact', () => {
  const base = themeSchema.parse({
    ...standard,
    appearance: { accent: 'red', mainChatCardColor: 'default' },
    light: {},
    dark: {},
  });
  const changed = withWallpaper(base, 'light', { image: 'assets/light.webp' });
  assert.equal(changed.dark, base.dark);
  assert.equal(changed.appearance, base.appearance);
  assert.equal(base.light?.backgrounds, undefined);
});

async function setupThemeDocument(t: TestContext) {
  const { applyDesktopColorMode } = await import('../desktop-color-mode.js');
  const { previewTheme } = await import('./desktop-theme.js');
  const props = new Map<string, string>();
  const classes = new Set<string>();
  const doc = Object.assign(new EventTarget(), {
    documentElement: {
      dataset: {},
      toggleAttribute() {},
      classList: {
        contains: (key: string) => classes.has(key),
        toggle: (key: string, on: boolean) => (on ? classes.add(key) : classes.delete(key)),
      },
      style: {
        setProperty: (key: string, value: string) => props.set(key, value),
        removeProperty: (key: string) => props.delete(key),
        getPropertyValue: (key: string) => props.get(key) ?? '',
      },
    },
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  t.after(() => {
    previewTheme();
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  return { doc, props, applyDesktopColorMode, previewTheme };
}

test('mode-specific tokens reach desktop and HeroUI without leaking across switches', async (t) => {
  const { props, applyDesktopColorMode, previewTheme } = await setupThemeDocument(t);
  const theme = themeSchema.parse({
    ...standard,
    dark: {
      colors: { background: '#111111', accent: '#222222', border: '#112244' },
      tokens: {
        metrics: {
          'hh-font-size-compact': '15px',
          'hh-space-2': '10px',
          'hh-radius-lg': '14px',
        },
        colors: {
          app: '#112233',
          field: '#223344',
          ink: '#abcdef',
          navigation: '#123456',
          blue: '#eeeeee',
        },
      },
    },
  });
  previewTheme({ theme, files: {} });
  applyDesktopColorMode('dark');
  for (const key of ['--app', '--background']) assert.equal(props.get(key), '#112233');
  for (const key of ['--ink', '--foreground']) assert.equal(props.get(key), '#abcdef');
  for (const key of ['--field', '--field-background']) assert.equal(props.get(key), '#223344');
  assert.equal(props.get('--navigation'), '#123456');
  assert.equal(props.get('--border'), '#112244');
  assert.equal(props.get('--hh-font-size-compact'), '15px');
  assert.equal(props.get('--hh-space-2'), '10px');
  assert.equal(props.get('--hh-radius-lg'), '14px');
  assert.equal(props.get('--accent'), '#eeeeee');
  assert.equal(props.get('--accent-foreground'), '#000000');
  assert.equal(props.get('--hh-primary-foreground'), '#ffffff');
  assert.equal(props.get('--hh-primary-background'), '#222222');
  const translucent = themeSchema.parse({
    ...standard,
    light: { colors: { accent: '#0000000d', userBubble: '#224466', assistantBubble: '#121212' } },
    dark: {
      colors: {
        background: '#18181bcc',
        accent: '#ffffff0d',
        userBubble: '#fffde4',
        assistantBubble: '#eeeeee',
      },
    },
  });
  previewTheme({ theme: translucent, files: {} });
  for (const mode of ['light', 'dark', 'light'] as const) {
    applyDesktopColorMode(mode);
    const onButton = mode === 'light' ? '#000000' : '#ffffff';
    const onBubble = mode === 'light' ? '#ffffff' : '#000000';
    assert.equal(props.get('--accent-foreground'), onButton);
    assert.equal(props.get('--hh-primary-foreground'), onButton);
    assert.equal(props.get('--user-foreground'), onBubble);
    assert.equal(props.get('--bubble-foreground'), onBubble);
  }

  previewTheme({
    theme: { ...theme, appearance: { accent: 'red', mainChatCardColor: 'default' } },
    files: {},
  });
  applyDesktopColorMode('dark');
  assert.equal(props.get('--accent'), 'var(--danger)');
  assert.equal(props.get('--accent-foreground'), 'var(--black)');
  assert.equal(props.get('--hh-primary-background'), 'var(--accent)');
  previewTheme();
  applyDesktopColorMode('light');
  assert.equal(props.get('--app'), hhTheme.colors.app);
  assert.equal(props.get('--accent'), 'var(--desktop-preset-blue)');
  assert.equal(props.get('--user-foreground'), hhTheme.colors.ink);
  assert.equal(props.get('--bubble-foreground'), hhTheme.colors.ink);
  assert.equal(props.has('--border'), false);
  for (const name of ['hh-font-size-compact', 'hh-space-2', 'hh-radius-lg'] as const)
    assert.equal(props.get('--' + name), hhTheme.metrics[name]);
  assert.equal(props.get('--field-background'), hhTheme.colors.field);
  assert.equal(props.has('--accent-foreground'), false);
  applyDesktopColorMode('dark');
  assert.equal(props.get('--field-background'), 'var(--default)');
  assert.equal(props.get('--app'), hhTheme.colors['app-dark']);
  assert.equal(props.get('--user-foreground'), '#ffffff');
  assert.equal(props.get('--bubble-foreground'), hhTheme.colors['ink-dark']);
});

test('the macOS bridge composites button ink over the resolved primary fill', async (t) => {
  const { doc, props, applyDesktopColorMode } = await setupThemeDocument(t);
  props.set('--accent-soft-foreground', '#123456');
  const messages: string[][] = [];
  const hh = {
    async postMessage({
      primary,
      primaryForeground,
    }: {
      primary: string;
      primaryForeground: string;
    }) {
      messages.push([primary, primaryForeground]);
    },
  };
  Object.assign(doc, {
    body: {},
    querySelector: () => null,
    defaultView: {
      get top() {
        return this;
      },
      getComputedStyle: () => doc.documentElement.style,
      webkit: { messageHandlers: { hh } },
    },
  });
  for (const [fill, ink] of [
    ['#ffffff', '#000000ff'],
    ['#ffffff', '#000000cc'],
    ['#ffffff80', '#00000080'],
  ] as const) {
    const colors = { 'hh-primary-background': fill, 'hh-primary-foreground': ink };
    const dark = { colors: { background: '#000000' }, tokens: { colors } };
    applyDesktopColorMode('dark', resolveTheme({ ...standard, dark }, 'dark'));
  }
  assert.deepEqual(messages, [
    ['#ffffff', '#000000'],
    ['#ffffff', '#333333'],
    ['#808080', '#404040'],
  ]);
});

test('accent backgrounds choose a readable foreground independently of button overrides', () => {
  for (const [accent, ink] of [
    ['#ff0000', '#000000'],
    ['#112244', '#ffffff'],
    ['#ffed99', '#000000'],
  ] as const) {
    const theme = themeSchema.parse({ ...standard, light: { colors: { accent } } });
    assert.equal(resolveTheme(theme, 'light').colors['hh-primary-foreground'], ink);
  }
});

test('derive readable button text after applying background overrides, preserving explicit ink', () => {
  const theme = themeSchema.parse({
    ...standard,
    light: {
      colors: { accent: '#ffed99' },
      tokens: { colors: { 'hh-primary-background': '#663399' } },
    },
    dark: {
      tokens: {
        colors: { 'hh-primary-background': '#ffffff', 'hh-primary-foreground': '#123456' },
      },
    },
  });
  assert.equal(resolveTheme(theme, 'light').colors['hh-primary-foreground'], '#ffffff');
  assert.equal(resolveTheme(theme, 'dark').colors['hh-primary-foreground'], '#123456');
});

test('explicit dark and button tokens win over general palette values', () => {
  const theme = themeSchema.parse({
    ...standard,
    dark: {
      tokens: {
        colors: {
          'app-dark': '#123456',
          app: '#aaaaaa',
          blue: '#888888',
          'hh-primary-background': '#663399',
        },
      },
    },
  });
  const dark = resolveTheme(theme, 'dark');
  assert.equal(dark.colors['app-dark'], '#123456');
  assert.equal(dark.colors['hh-primary-background'], '#663399');
  assert.equal(dark.colors['hh-primary-border'], hhTheme.colors['hh-primary-border']);
});

test('editing an older shared palette leaves dark mode intact through a ZIP round trip', async () => {
  const { workbenchManifest } = await import('../../../workbench/style-workbench-state.js');
  const tokens = { colors: { app: '#fffdec', ink: '#112233' }, metrics: {} };
  const theme = themeSchema.parse({ ...standard, light: { tokens }, dark: { tokens } });
  const night = resolveTheme(theme, 'dark');
  assert.equal(resolveTheme(theme, 'light').colors.app, '#fffdec');
  assert.equal(night.colors['app-dark'], hhTheme.colors['app-dark']);
  assert.equal(night.colors['ink-dark'], hhTheme.colors['ink-dark']);
  const light = resolveTheme(theme, 'light');
  light.colors.app = '#abcdef';
  const manifest = workbenchManifest(hhTheme, hhTheme, theme, { light });
  const bytes = await packSkin({ theme: manifest, files: {} });
  const restored = await readPackage(new File([bytes], 'theme.zip'));
  assert.deepEqual(resolveTheme(restored.theme, 'dark'), night);
  assert.deepEqual(resolveTheme(restored.theme, 'light'), light);
  assert.deepEqual(theme.dark?.tokens, tokens);
});

test('base edits round-trip without recoloring buttons or copying light keys into dark mode', async () => {
  const { workbenchManifest } = await import('../../../workbench/style-workbench-state.js');
  const edited: HhTheme = structuredClone(hhTheme);
  edited.colors.blue = '#ffee99';
  edited.colors.app = '#112233';
  edited.colors.ink = edited.colors['ink-dark'] = '#777777';
  edited.colors['navigation-dark'] = '#334455';
  edited.metrics['hh-font-size-base'] = '18px';
  const theme = workbenchManifest(edited, hhTheme);
  assert.deepEqual(theme.dark?.tokens?.colors, {
    blue: '#ffee99',
    'ink-dark': '#777777',
    'navigation-dark': '#334455',
  });
  const day = resolveTheme(theme, 'light');
  const night = resolveTheme(theme, 'dark');
  assert.equal(day.colors.app, '#112233');
  assert.equal(night.colors['ink-dark'], '#777777');
  assert.equal(day.colors.navigation, hhTheme.colors.navigation);
  assert.equal(night.colors['app-dark'], hhTheme.colors['app-dark']);
  assert.equal(night.colors['navigation-dark'], '#334455');
  assert.equal(night.metrics['hh-font-size-base'], '18px');
  for (const palette of [day, night]) {
    assert.equal(palette.colors.blue, edited.colors.blue);
    for (const key of [
      'hh-primary-background',
      'hh-primary-border',
      'hh-primary-foreground',
    ] as const)
      assert.equal(palette.colors[key], edited.colors[key]);
  }
});
