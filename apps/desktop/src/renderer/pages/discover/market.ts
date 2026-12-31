export const marketKinds = ['plugin', 'theme', 'pet', 'idea'] as const;
export const defaultRegistry = 'https://market.hi-harness.com/registry/v1/';
export type MarketKind = (typeof marketKinds)[number];

export interface MarketLink {
  kind: MarketKind;
  id: string;
  source: string;
  registry?: string;
  version?: string;
}

export function discoverTab(selection: MarketKind | MarketLink = 'plugin') {
  return typeof selection === 'string'
    ? { kind: selection, link: undefined }
    : { kind: selection.kind, link: selection };
}

export function marketURL(value: string) {
  if (!/^https?:\/\/[^/]/i.test(value) || /[\s\\#\p{Cc}\uFFFD]|%(?![\da-f]{2})/iu.test(value))
    throw Error('invalid_source');
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !local))
    throw Error('invalid_source');
  return url;
}

export function registryRoot(source: string) {
  const url = marketURL(source);
  if (url.pathname === '/') url.pathname = '/registry/v1/';
  else if (url.pathname.endsWith('.json')) return new URL('.', url).href;
  else if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

const identifier = /^[\w][\w.@+-]*$/;
export function parseMarketLink(value: unknown, registry: string): MarketLink | undefined {
  if (typeof value !== 'string' || !/^hiharness:\/\/market\/(import|open)\?[^#\s]+$/i.test(value))
    return;
  try {
    const url = new URL(value);
    const query = url.searchParams;
    const kind = marketKinds.find((k) => k === query.get('kind'));
    const source = query.get('source');
    if (!kind || !source || query.size !== new Set(query.keys()).size) return;
    if (url.pathname === '/open') {
      const name = query.get('registry');
      const slug = query.get('slug');
      const version = query.get('version');
      if (
        query.size !== 6 ||
        query.get('v') !== '1' ||
        !name ||
        !slug ||
        !version ||
        ![source, name, slug].every((part) => identifier.test(part))
      )
        return;
      return {
        kind,
        id: [kind, source, slug].join('/'),
        registry: name,
        version,
        source: registryRoot(registry),
      };
    }
    const id = query.get('id');
    if (url.pathname !== '/import' || query.size !== 3 || !id) return;
    const parts = id.split('/');
    if (
      !(parts.length === 1 || (parts.length === 3 && parts[0] === kind)) ||
      !parts.every((part) => identifier.test(part))
    )
      return;
    return { kind, id, source: marketURL(source).href };
  } catch {
    return;
  }
}

export function matchesTarget(item: { id: string; version: string }, target: MarketLink) {
  return (
    (item.id === target.id || item.id.split('/').at(-1) === target.id) &&
    (!target.version || item.version === target.version)
  );
}

export function pageOf<T>(items: readonly T[], page: number, pageSize: number) {
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  const current = Math.min(pages, Math.max(1, page));
  return {
    items: items.slice((current - 1) * pageSize, current * pageSize),
    total: items.length,
    page: current,
    pageSize,
    pages,
  };
}
