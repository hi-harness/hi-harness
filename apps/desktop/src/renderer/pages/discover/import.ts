import type { IdeaView } from '@hi-harness/contracts';
import { chooseTheme, readThemes, unpackTheme } from '../../app/market-theme.js';
import { desktopIdentity } from '../../host/account-client.js';
import { client } from '../../host/chat-client.js';
import { desktopLanguage } from '../../i18n/locale.js';
import { importPetArchive, inspectPetArchive } from '../pets/pet-archive.js';
import { pluginSpec, readArchive, type MarketItem } from './catalog.js';
import type { MarketKind } from './market.js';

export type IdeaActions = {
  imported?: Set<string>;
  compose(text: string): void;
  open(idea: IdeaView): void;
};

export async function installedItems(kind: MarketKind) {
  switch (kind) {
    case 'plugin':
      return (await client.plugins()).items.map(({ manifest }) => manifest);
    case 'pet':
      return (await client.pets()).items;
    case 'theme':
      return readThemes().items;
    case 'idea':
      return [];
  }
}

export async function importItem(
  item: MarketItem,
  root: string,
  signal: AbortSignal,
  ideas?: IdeaActions,
) {
  const identity = desktopIdentity();
  function current() {
    signal.throwIfAborted();
    if (identity !== desktopIdentity()) throw Error('identity_changed');
  }
  current();
  switch (item.kind) {
    case 'plugin': {
      const { permissions, pluginId } = item.data;
      const installed = await client.installPlugin(
        pluginSpec(item),
        permissions.length ? permissions : undefined,
      );
      current();
      if (
        installed.pluginId !== pluginId ||
        installed.version !== item.version ||
        installed.state !== 'enabled'
      )
        throw Error('unconfirmed');
      window.dispatchEvent(new Event('hh-plugins-changed'));
      return;
    }
    case 'pet': {
      const bytes = await readArchive(item, root, signal);
      current();
      const [{ item: pet }, catalog] = await Promise.all([inspectPetArchive(bytes), client.pets()]);
      current();
      if (
        pet.id !== item.data.manifestId ||
        pet.version !== item.version ||
        pet.contentDigest !== item.data.contentDigest
      )
        throw Error('integrity_mismatch');
      const previous = catalog.items.find((entry) => entry.id === pet.id);
      if (previous?.contentDigest === pet.contentDigest) return;
      await importPetArchive(bytes, previous?.contentDigest ?? null);
      current();
      if (
        !(await client.pets()).items.some(
          (entry) => entry.id === pet.id && entry.contentDigest === pet.contentDigest,
        )
      )
        throw Error('unconfirmed');
      return;
    }
    case 'theme': {
      const bytes = await readArchive(item, root, signal);
      const theme = await unpackTheme(bytes, item.data.manifestId, item.version);
      current();
      chooseTheme(theme.id, theme);
      return;
    }
    case 'idea': {
      const data = item.data;
      if (!ideas) throw Error('unavailable');
      if (data.mode === 'draft') return ideas.compose(data.text[desktopLanguage()]);
      const registered = (await client.pluginUi('desktop')).ideas?.find(
        (entry) => entry.pluginId === data.pluginId && entry.id === data.ideaId,
      );
      current();
      if (!registered) throw Error('missing_idea');
      return ideas.open(registered);
    }
  }
}
