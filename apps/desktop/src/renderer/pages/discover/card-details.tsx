import { useEffect, useState } from 'react';
import { t } from '../../i18n/locale.js';
import {
  pluginSpec,
  resolveCard,
  type Catalog,
  type MarketCard,
  type MarketItem,
} from './catalog.js';

type Plugin = Extract<MarketItem, { kind: 'plugin' }>;

export function PluginInfo({ item }: { item: Plugin }) {
  return (
    <small>
      {pluginSpec(item)}
      {item.data.permissions.length > 0 && (
        <span>{t('discover.permissions', { permissions: item.data.permissions.join(', ') })}</span>
      )}
    </small>
  );
}

export interface LocalItem {
  id: string;
  version: string;
  contentDigest?: string;
}

// Market slugs can differ from manifest IDs. Resolve only the visible page, and
// only when an installed version might match or plugin permissions need review.
export function useCardDetails(
  catalog: Catalog | undefined,
  cards: MarketCard[],
  installed: readonly LocalItem[],
) {
  const [details, setDetails] = useState(new Map<MarketCard, MarketItem | null>());
  useEffect(() => {
    if (!catalog || catalog.kind === 'idea') return;
    const versions = new Set(installed.map((entry) => entry.version));
    const queue = cards.filter(
      (card) =>
        card.availability === 'ready' && (catalog.kind === 'plugin' || versions.has(card.version)),
    );
    const controller = new AbortController();
    const signal = controller.signal;
    setDetails(new Map());
    async function resolveNext(list: Catalog) {
      while (!signal.aborted) {
        const card = queue.shift();
        if (!card) return;
        let item: MarketItem | null = null;
        try {
          const resolved = await resolveCard(list, card, signal);
          if (resolved.kind === 'plugin') pluginSpec(resolved);
          item = resolved;
        } catch {
          // Keep the catalog browsable. Only a plugin needs its metadata before a click.
        }
        if (!signal.aborted) setDetails((previous) => new Map(previous).set(card, item));
      }
    }
    for (let i = 0; i < 3; i++) void resolveNext(catalog);
    return () => controller.abort();
  }, [catalog, cards, installed]);
  return details;
}
