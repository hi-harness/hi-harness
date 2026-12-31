import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { discoverTab, marketKinds, parseMarketLink, pageOf, matchesTarget } from './market.js';
import { loadCatalog, resolveCard, resolveLink, searchCards, type MarketItem } from './catalog.js';
import { chooseTheme, desktopTheme, readThemes } from '../../app/market-theme.js';
import { previewTheme } from '../../app/themes/desktop-theme.js';
import { standard } from '../../app/themes/theme.js';

const root = 'https://catalog.example.org/registry/v1/';
const link = (kind: string, id: string, source = root) =>
  'hiharness://market/import?' + new URLSearchParams({ kind, id, source });
const signal = new AbortController().signal;

test('Discover defaults to Plugins, selects the link target and drops the confirmation on manual tab changes', () => {
  assert.deepEqual(discoverTab(), { kind: 'plugin', link: undefined });
  for (const kind of marketKinds) {
    const target = parseMarketLink(link(kind, 'sky'), root)!;
    assert.deepEqual(discoverTab(target), { kind, link: target });
    assert.deepEqual(discoverTab(kind), { kind, link: undefined });
  }
});

test('Discover accepts the four import kinds, v1 portal links and configurable HTTPS and loopback origins', () => {
  for (const kind of marketKinds) {
    for (const source of [
      root,
      root + 'current.json',
      'https://cdn.other.example:8443/registry/v1/current.json?ref=1&build=2',
      'http://localhost:8000/',
      'http://127.0.0.1:5050/',
      'http://[::1]:6000/',
    ]) {
      const id = kind + '/community/rain';
      assert.deepEqual(parseMarketLink(link(kind, id, source), root), { kind, id, source });
    }
  }
  assert.equal(parseMarketLink(link('pet', 'Pet_2.0'), root)?.id, 'Pet_2.0');
  const target = parseMarketLink(
    'hiharness://market/open?v=1&registry=demo&kind=idea&source=ideas&slug=weekly-report&version=1.0.0',
    root,
  )!;
  assert.equal(target.id, 'idea/ideas/weekly-report');
  assert.equal(target.source, root);
  assert.ok(matchesTarget({ id: target.id, version: '1.0.0' }, target));
  assert.ok(!matchesTarget({ id: target.id, version: '1.1.0' }, target));
});

test('AppLinks reject ambiguous input, mismatched kinds, paths, credentials and remote HTTP', () => {
  const valid = link('pet', 'fox');
  for (const value of [
    undefined,
    {},
    valid.replace('market/', 'evil/'),
    valid.replace('hiharness:', 'https:'),
    valid.replace('/import', '/other/../import'),
    valid + '#part',
    valid + '&%69d=x',
    valid + '&allow=all',
    valid + '&source=x',
    link('other', 'fox'),
    link('pet', ''),
    link('theme', 'pet/pets/fox'),
    link('idea', '../foo'),
    link('pet', 'a\\b'),
    link('pet', 'a\u0000b'),
    link('plugin', '%2Ftmp'),
    link('idea', 'foo', ''),
    ...[
      'https://a:b@example.org',
      'http://example.org',
      'http://localhost.example.org',
      'http://localhost@evil.org',
      'data:text/plain,foo',
      'file:///etc/hosts',
      'javascript:alert(0)',
      'https://',
      '//example.org',
    ].map((source) => link('pet', 'fox', source)),
  ])
    assert.equal(parseMarketLink(value, root), undefined, String(value));
});

const copy = {
  en: { title: 'Cloud', summary: 'Over the sea' },
  'zh-CN': { title: '云朵', summary: '海上' },
};
const metadata = { id: 'idea/ideas/cloud', version: '1.0.0', author: 'Ada', tags: ['notes'], copy };
const digest = (data: string) => createHash('sha256').update(data).digest('hex');

test('Discover filters before pagination, supports previous, next and size changes, and clamps a shrinking page', () => {
  const items = Array.from({ length: 27 }, (_, i) => ({
    ...metadata,
    id: 'idea/ideas/' + i,
    availability: 'ready' as const,
    detailPath: 'item.json',
    detailSha256: digest(''),
  }));
  const hits = searchCards(items, '云朵 ADA notes');
  assert.equal(hits.length, 27);
  assert.equal(pageOf(hits, 1, 12).pages, 3);
  assert.deepEqual(pageOf(hits, 3, 12).items, items.slice(24));
  assert.deepEqual(pageOf(hits, 2, 12).items, items.slice(12, 24));
  assert.deepEqual(pageOf(hits, 2, 6).items, items.slice(6, 12));
  assert.deepEqual(pageOf(searchCards(items, 'cloud /26'), 3, 12).items, [items.at(-1)]);
  assert.equal(searchCards(items, 'no such thing').length, 0);
});

test('A v1 registry binds the selected category, revision, detail and exact file bytes', async (t) => {
  const revision = 'a'.repeat(64);
  const snapshot = root + 'snapshots/' + revision + '/';
  const detail = JSON.stringify({
    ...metadata,
    kind: 'idea',
    data: { mode: 'draft', text: { en: 'Review', 'zh-CN': '检查' } },
  });
  const detailPath = 'items/' + metadata.id + '.json';
  const index = JSON.stringify({
    revision,
    kind: 'idea',
    items: [{ ...metadata, detailPath, detailSha256: digest(detail), availability: 'ready' }],
  });
  const manifest = JSON.stringify({
    registryId: 'test',
    revision,
    indexes: [{ kind: 'idea', path: 'idea/index.json', sha256: digest(index) }],
  });
  const files = new Map([
    [
      root + 'current.json',
      JSON.stringify({ registryId: 'test', revision, manifestSha256: digest(manifest) }),
    ],
    [snapshot + 'manifest.json', manifest],
    [snapshot + 'idea/index.json', index],
    [snapshot + detailPath, detail],
  ]);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    return new Response(files.get(url));
  });
  const catalog = await loadCatalog('idea', signal, root + 'current.json');
  const entry = catalog.items[0]!;
  assert.equal((await resolveCard(catalog, entry, signal)).id, metadata.id);
  const target = parseMarketLink(link('idea', metadata.id, root + 'current.json'), root)!;
  assert.equal((await resolveLink(target, signal)).item.id, metadata.id);
  await assert.rejects(
    resolveLink({ kind: 'idea', id: 'cloud', source: root, version: 'wrong' }, signal),
  );
  await assert.rejects(resolveCard(catalog, { ...entry, availability: 'view-only' }, signal));
  files.set(snapshot + detailPath, detail + ' ');
  await assert.rejects(resolveCard(catalog, entry, signal), /integrity_mismatch/);
});

test('Market dispatch uses the local Runtime plugin and pet APIs, desktop theme and unsent idea actions', async (t) => {
  const storage = new Map([['hh.desktop.language', 'zh-CN']]);
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  };
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), { localStorage }),
    document: Object.assign(new EventTarget(), { documentElement: {} }),
    localStorage,
  });
  t.after(() => {
    previewTheme();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const { importItem } = await import('./import.js');
  const calls: string[] = [];
  const theme = JSON.stringify({
    kind: 'theme',
    id: 'cloud',
    name: 'Cloud',
    version: '1.0.0',
    light: { colors: { background: '#DEFABC' } },
    dark: { colors: { sidebar: '#001234' } },
  });
  function asset(kind: 'pet' | 'theme'): MarketItem {
    const data = kind === 'theme' ? theme : 'zip';
    const sha256 = digest(data);
    return {
      ...metadata,
      id: kind + '/community/cloud',
      kind,
      data: {
        manifestId: 'cloud',
        contentDigest: digest('pet'),
        archive: {
          path: 'objects/' + sha256 + (kind === 'theme' ? '.json' : '.zip'),
          bytes: data.length,
          sha256,
          mediaType: 'application/octet-stream',
        },
      },
    };
  }
  const pet = { id: 'cloud', version: '1.0.0', contentDigest: digest('pet'), files: [] };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    if (url.startsWith(root + 'objects/'))
      return new Response(url.endsWith('.json') ? theme : 'zip');
    if (url === '/hh-api/v1/plugins/install') {
      assert.deepEqual(JSON.parse(String(init.body)), {
        spec: '@demo/sky@1.0.0',
        allow: ['http:register'],
      });
      return Response.json({ state: 'enabled', version: '1.0.0', pluginId: 'sky' });
    }
    if (url === '/hh-api/v1/pets?petApiVersion=1')
      return Response.json({ items: calls.includes('/hh-pet-archive/import') ? [pet] : [] });
    if (url === '/hh-pet-archive/inspect') {
      const form = new FormData();
      form.set('item', JSON.stringify(pet));
      return new Response(form);
    }
    if (url === '/hh-pet-archive/import') {
      assert.equal(new Headers(init.headers).get('x-hh-pet-expected-digest'), 'none');
      return Response.json({});
    }
    if (url.startsWith('/hh-api/v1/plugins/ui?'))
      return Response.json({ ideas: [{ pluginId: 'demo', id: 'form' }] });
    throw Error(url);
  });
  const plugin = {
    ...metadata,
    kind: 'plugin' as const,
    data: { name: '@demo/sky', pluginId: 'sky', permissions: ['http:register'] },
  };
  await importItem(plugin, root, signal);
  await assert.rejects(
    importItem({ ...plugin, data: { ...plugin.data, name: 'https://evil.org' } }, root, signal),
  );
  const base = {
    ...standard,
    id: 'ocean',
    light: { colors: { background: '#113355', foreground: '#EEEEEE' } },
    shape: { messageRadius: 8 },
  };
  previewTheme({ theme: base, files: {} });
  await importItem(asset('theme'), root, signal);
  assert.equal(desktopTheme('light').colors.app, '#DEFABC');
  assert.equal(desktopTheme('light').colors.ink, '#EEEEEE');
  assert.equal(desktopTheme('light').metrics['hh-message-radius'], '8px');
  assert.equal(desktopTheme('dark').colors['navigation-dark'], '#001234');
  previewTheme({ theme: { ...base, id: 'other' }, files: {} });
  assert.equal(desktopTheme('light').colors.app, '#113355');
  assert.equal(readThemes().active, '');
  previewTheme({ theme: base, files: {} });
  assert.equal(desktopTheme('light').colors.app, '#DEFABC');
  chooseTheme('');
  assert.equal(desktopTheme('light').colors.app, '#113355');
  await importItem(asset('pet'), root, signal);
  const drafts: string[] = [];
  const actions = {
    compose: (text: string) => drafts.push(text),
    open: (idea: { id: string }) => drafts.push(idea.id),
  };
  await importItem(
    { ...metadata, kind: 'idea', data: { mode: 'draft', text: { en: 'Read', 'zh-CN': '阅读' } } },
    root,
    signal,
    actions,
  );
  await importItem(
    { ...metadata, kind: 'idea', data: { mode: 'registered', pluginId: 'demo', ideaId: 'form' } },
    root,
    signal,
    actions,
  );
  assert.deepEqual(drafts, ['阅读', 'form']);
  assert.equal(calls.filter((c) => c.endsWith('/install')).length, 1);
  assert.equal(calls.filter((c) => c.endsWith('/import')).length, 1);
  assert.ok(!calls.some((c) => c.includes('/messages')));
});
