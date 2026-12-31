import { z } from 'zod';
import { petZipMaxBytes, pluginPackageSpec } from '@hi-harness/contracts';
import { desktopBridge } from '../../host/desktop-bridge.js';
import { desktopIdentity } from '../../host/account-client.js';
import {
  defaultRegistry,
  matchesTarget,
  marketURL,
  registryRoot,
  type MarketKind,
  type MarketLink,
} from './market.js';

export const registry = import.meta.env?.VITE_HH_MARKET_REGISTRY_URL || defaultRegistry;

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const text = z.string().min(1);
const copy = z.object({ title: text, summary: z.string() });
const metadata = z.object({
  id: text,
  version: text,
  author: z.string(),
  tags: z.array(z.string()).default([]),
  copy: z.object({ en: copy, 'zh-CN': copy }),
});
const card = metadata.extend({
  detailPath: text,
  detailSha256: hash,
  availability: z.enum(['ready', 'view-only']),
});
const file = z.object({ path: text, sha256: hash });
const asset = z.object({
  manifestId: text,
  contentDigest: hash,
  archive: file.extend({ bytes: z.number().int().positive(), mediaType: text }),
});
const detail = z.discriminatedUnion('kind', [
  metadata.extend({ kind: z.literal('theme'), data: asset }),
  metadata.extend({ kind: z.literal('pet'), data: asset }),
  metadata.extend({
    kind: z.literal('plugin'),
    data: z.object({
      name: text,
      pluginId: text,
      permissions: z.array(text).default([]),
    }),
  }),
  metadata.extend({
    kind: z.literal('idea'),
    data: z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('draft'), text: z.object({ en: text, 'zh-CN': text }) }),
      z.object({ mode: z.literal('registered'), pluginId: text, ideaId: text }),
    ]),
  }),
]);
export type MarketItem = z.infer<typeof detail>;
export type MarketCard = z.infer<typeof card>;
export interface Catalog {
  root: string;
  registryId: string;
  revision: string;
  kind: MarketKind;
  items: MarketCard[];
}

export function searchCards(items: MarketCard[], query: string) {
  const words = query.toLowerCase().trim().split(/\s+/);
  return items.filter(({ id, copy, author, tags }) => {
    const content = [
      id,
      author,
      ...tags,
      ...Object.values(copy).flatMap((c) => [c.title, c.summary]),
    ]
      .join(' ')
      .toLowerCase();
    return words.every((word) => content.includes(word));
  });
}

async function read(url: string, signal: AbortSignal, expected?: string) {
  const href = marketURL(url).href;
  const native = desktopBridge();
  signal.throwIfAborted();
  if (native) {
    const value = await native.postMessage({
      method: 'marketRead',
      identity: desktopIdentity(),
      url: href,
      ...(expected ? { sha256: expected } : {}),
    });
    signal.throwIfAborted();
    if (typeof value !== 'string') throw Error('invalid_market');
    const data = atob(value);
    const bytes = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i);
    return bytes;
  }
  // The public registry does not serve CORS headers. Vite relays only its configured registry.
  const base = registryRoot(registry);
  const path =
    typeof location !== 'undefined' && /^https?:$/.test(location.protocol) && href.startsWith(base)
      ? '/hh-market/' + href.slice(base.length)
      : href;
  const response = await fetch(path, {
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  });
  if (!response.ok || !response.body) throw Error('unavailable');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > petZipMaxBytes) {
      await reader.cancel();
      throw Error('too_large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (expected) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('') !== expected)
      throw Error('integrity_mismatch');
  }
  return bytes;
}

const json = (bytes: Uint8Array): unknown =>
  JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
const pointer = z.object({ registryId: text, revision: hash, manifestSha256: hash });
const manifest = z.object({
  registryId: text,
  revision: hash,
  indexes: z.array(file.extend({ kind: text })),
});
const index = z.object({ kind: text, revision: hash, items: z.array(card) });

export async function loadCatalog(
  kind: MarketKind,
  signal: AbortSignal,
  source = registry,
): Promise<Catalog> {
  const root = registryRoot(source);
  const url = marketURL(source);
  const current = pointer.parse(
    json(
      await read(
        url.pathname.endsWith('.json') ? url.href : new URL('current.json', root).href,
        signal,
      ),
    ),
  );
  const { revision, registryId } = current;
  const snapshot = new URL('snapshots/' + revision + '/', root);
  const contents = manifest.parse(
    json(await read(new URL('manifest.json', snapshot).href, signal, current.manifestSha256)),
  );
  const entry = contents.indexes.find((item) => item.kind === kind);
  if (
    contents.revision !== revision ||
    contents.registryId !== registryId ||
    entry?.path !== kind + '/index.json'
  )
    throw Error('invalid_market');
  const list = index.parse(
    json(await read(new URL(entry.path, snapshot).href, signal, entry.sha256)),
  );
  if (list.kind !== kind || list.revision !== revision) throw Error('invalid_market');
  return { kind, root, revision, registryId, items: list.items };
}

export async function resolveCard(catalog: Catalog, item: MarketCard, signal: AbortSignal) {
  const { root, kind, revision } = catalog;
  if (
    item.availability !== 'ready' ||
    !item.id.startsWith(kind + '/') ||
    !/^[\w-]+\/[\w-]+\/[\w-]+$/.test(item.id) ||
    item.detailPath !== 'items/' + item.id + '.json'
  )
    throw Error('invalid_market');
  const url = new URL('snapshots/' + revision + '/' + item.detailPath, root);
  const result = detail.parse(json(await read(url.href, signal, item.detailSha256)));
  if (result.kind !== kind || result.id !== item.id || result.version !== item.version)
    throw Error('integrity_mismatch');
  return result;
}

export async function resolveLink(target: MarketLink, signal: AbortSignal) {
  // A portal link identifies the registry pointer. Resolve a current, listed card
  // instead of trusting arbitrary package details from the link.
  const catalog = await loadCatalog(target.kind, signal, target.source);
  const matches = catalog.items.filter((item) => matchesTarget(item, target));
  if ((target.registry && target.registry !== catalog.registryId) || matches.length !== 1)
    throw Error('missing_item');
  return { item: await resolveCard(catalog, matches[0]!, signal), root: catalog.root };
}

export async function readArchive(
  item: Extract<MarketItem, { kind: 'theme' | 'pet' }>,
  root: string,
  signal: AbortSignal,
) {
  const { archive } = item.data;
  if (!/^objects\/[a-f0-9]{64}\.(zip|json)$/.test(archive.path)) throw Error('invalid_market');
  const bytes = await read(new URL(archive.path, root).href, signal, archive.sha256);
  if (archive.bytes !== bytes.length) throw Error('integrity_mismatch');
  return bytes;
}

export function pluginSpec(item: Extract<MarketItem, { kind: 'plugin' }>) {
  const spec = item.data.name + '@' + item.version;
  if (pluginPackageSpec(spec)?.version !== item.version) throw Error('invalid_market');
  return spec;
}
