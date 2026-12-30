import { Tabs } from '@heroui/react/tabs';
import { useEffect, useMemo, useRef, useState } from 'react';
import { chooseTheme, readThemes } from '../../app/market-theme.js';
import { desktopIdentity } from '../../host/account-client.js';
import { t, useDesktopLanguage } from '../../i18n/locale.js';
import { Drawer, Icon, IconButton } from '../../ui/components.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useResultToast } from '../../ui/result-toast.js';
import { UiSearchField } from '../../ui/ui-search-field.js';
import {
  loadCatalog,
  pluginSpec,
  resolveCard,
  resolveLink,
  searchCards,
  type Catalog,
  type MarketCard,
  type MarketItem,
} from './catalog.js';
import { importItem, installedItems, type IdeaActions } from './import.js';
import {
  discoverTab,
  marketKinds,
  matchesTarget,
  type MarketKind,
  type MarketLink,
} from './market.js';
import { usePagination } from './pagination.js';
import { useCardDetails, PluginInfo, type LocalItem } from './card-details.js';
import './discover.css';

const icons = { plugin: 'puzzle', theme: 'wand', pet: 'robot-companion', idea: 'ideas' } as const;
type Target = { item: MarketItem; root: string };
type Request = MarketLink | MarketCard | Target;
type Props = {
  link?: MarketLink | undefined;
  ideas?: IdeaActions | undefined;
  onPetImported?: () => void;
};

export function DiscoverPage({ link: initial, ideas }: Props) {
  const [{ kind, link }, setTab] = useState(() => discoverTab(initial));
  const [busy, setBusy] = useState(false);
  return (
    <section className="page card-tab discover-page">
      <div className="card-tab-surface">
        <header className="card-tab-header">
          <h1>{t('discover.title')}</h1>
        </header>
        <Tabs
          selectedKey={kind}
          onSelectionChange={(key) => setTab(discoverTab(key as MarketKind))}
          isDisabled={busy}
        >
          <Tabs.ListContainer>
            <Tabs.List aria-label={t('discover.title')}>
              {marketKinds.map((value) => (
                <Tabs.Tab key={value} id={value}>
                  {t(`discover.${value}`)}
                  <Tabs.Indicator />
                </Tabs.Tab>
              ))}
            </Tabs.List>
          </Tabs.ListContainer>
          <Tabs.Panel id={kind}>
            <MarketList
              key={kind}
              kind={kind}
              ideas={ideas}
              link={link?.kind === kind ? link : undefined}
              onBusy={setBusy}
            />
          </Tabs.Panel>
        </Tabs>
      </div>
    </section>
  );
}

export function MarketList({
  kind,
  link,
  ideas,
  onPetImported,
  onBusy,
}: Props & { kind: MarketKind; onBusy?: (busy: boolean) => void }) {
  const locale = useDesktopLanguage();
  const [catalog, setCatalog] = useState<Catalog>();
  const [query, setQuery] = useState(link?.id ?? '');
  const [refresh, setRefresh] = useState(0);
  const [failed, setFailed] = useState(false);
  const [installed, setInstalled] = useState<readonly LocalItem[]>([]);
  const [completed, setCompleted] = useState(new Map<string, MarketItem>());
  const [themes, setThemes] = useState(() => (kind === 'theme' ? readThemes() : undefined));
  const [busy, setBusy] = useState('');
  const [confirm, setConfirm] = useState<MarketLink | Target | undefined>(link);
  const [failure, setFailure] = useState('');
  const operation = useRef<AbortController | null>(null);
  const { toast, showToast, dismissToast } = useResultToast();
  useEffect(() => {
    if (kind !== 'theme') return;
    const refreshSelection = () => setThemes(readThemes());
    document.addEventListener('hh-theme-change', refreshSelection);
    return () => document.removeEventListener('hh-theme-change', refreshSelection);
  }, [kind]);
  useEffect(
    () => () => {
      operation.current?.abort();
    },
    [],
  );
  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    setCatalog(undefined);
    setCompleted(new Map());
    setFailed(false);
    void loadCatalog(kind, signal).then(
      (value) => {
        if (!signal.aborted) setCatalog(value);
      },
      () => {
        if (!signal.aborted) setFailed(true);
      },
    );
    void installedItems(kind).then(
      (value) => {
        if (!signal.aborted) setInstalled(value);
      },
      () => {
        if (!signal.aborted) showToast(t('discover.statusError'), 'danger');
      },
    );
    return () => request.abort();
  }, [kind, refresh]);

  const filtered = useMemo(() => searchCards(catalog?.items ?? [], query), [catalog, query]);
  const results = usePagination(filtered);
  const details = useCardDetails(catalog, results.items, installed);

  function close() {
    if (operation.current) return;
    setConfirm(undefined);
    setFailure('');
  }

  async function run(request: Request) {
    if (operation.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    const identity = desktopIdentity();
    const active = () => !signal.aborted && identity === desktopIdentity();
    operation.current = controller;
    onBusy?.(true);
    setBusy('item' in request ? request.item.id : request.id);
    dismissToast();
    setFailure('');
    try {
      let target: Target;
      if ('item' in request) target = request;
      else if ('source' in request) target = await resolveLink(request, signal);
      else {
        if (!catalog) return;
        target = { item: await resolveCard(catalog, request, signal), root: catalog.root };
      }
      if (!active()) return;
      const { item, root } = target;
      if (item.kind === 'plugin' && 'source' in request) {
        pluginSpec(item);
        setConfirm(target);
        return;
      }
      await importItem(item, root, signal, ideas);
      if (item.kind === 'idea') ideas?.imported?.add(item.id + '@' + item.version);
      if (!active()) return;
      if (item.kind === 'theme') setThemes(readThemes());
      setConfirm(undefined);
      setCompleted((previous) => new Map(previous).set(item.id + '@' + item.version, item));
      showToast(t(kind === 'plugin' ? 'discover.installed' : 'discover.imported'));
      if (kind === 'pet') onPetImported?.();
    } catch (error) {
      if (!active()) return;
      const reason = error instanceof Error ? error.message : '';
      const message = t(
        reason === 'missing_idea'
          ? 'discover.missingIdea'
          : reason === 'missing_item'
            ? 'discover.missingItem'
            : reason === 'integrity_mismatch'
              ? 'discover.changed'
              : 'discover.importError',
      );
      if (confirm) setFailure(message);
      else showToast(message, 'danger');
    } finally {
      operation.current = null;
      if (!signal.aborted) {
        setBusy('');
        onBusy?.(false);
      }
    }
  }

  const action = t(kind === 'plugin' ? 'discover.install' : 'discover.import');
  const plugin =
    confirm && 'item' in confirm && confirm.item.kind === 'plugin' ? confirm.item : undefined;
  return (
    <div className="discover-list">
      {toast}
      <div className="discover-tools">
        <UiSearchField
          value={query}
          ariaLabel={t('discover.search')}
          placeholder={t('discover.search')}
          onChange={(value) => {
            setQuery(value);
            results.reset();
          }}
        />
        <IconButton
          icon="refresh"
          label={t('discover.refresh')}
          disabled={!!busy}
          onClick={() => {
            results.reset();
            setRefresh((n) => n + 1);
          }}
        />
      </div>
      {failed ? (
        <div role="alert" className="discover-state">
          {t(navigator.onLine ? 'discover.error' : 'discover.offline')}
          <button className="pill" onClick={() => setRefresh((n) => n + 1)}>
            {t('market.retry')}
          </button>
        </div>
      ) : !catalog ? (
        <LoadingLabel>{t('discover.loading')}</LoadingLabel>
      ) : !results.items.length ? (
        <p role="status">{t(query.trim() ? 'discover.noResults' : 'discover.empty')}</p>
      ) : (
        <>
          <div className="card-tab-grid discover-grid">
            {results.items.map((card) => {
              const { title, summary } = card.copy[locale];
              const key = card.id + '@' + card.version;
              const detail = completed.get(key) ?? details.get(card);
              const id =
                detail?.kind === 'plugin'
                  ? detail.data.pluginId
                  : detail?.kind === 'pet' || detail?.kind === 'theme'
                    ? detail.data.manifestId
                    : undefined;
              const current = installed.some(
                (entry) =>
                  entry.version === card.version &&
                  entry.id === id &&
                  (detail?.kind !== 'pet' || entry.contentDigest === detail.data.contentDigest),
              );
              const done = completed.has(key) || current || ideas?.imported?.has(key);
              const available = card.availability === 'ready';
              const skin = themes?.items.find(
                (entry) => entry.id === id && entry.version === card.version,
              );
              return (
                <article
                  key={card.id}
                  className="tab-card discover-card"
                  aria-label={title}
                  data-target={link && matchesTarget(card, link)}
                >
                  <header>
                    <Icon name={icons[kind]} />
                    <h2>{title}</h2>
                  </header>
                  <p>{summary}</p>
                  <small>
                    {card.author} · v{card.version}
                  </small>
                  {detail?.kind === 'plugin' && !done && <PluginInfo item={detail} />}
                  {kind === 'plugin' && available && !detail ? (
                    detail === null ? (
                      <footer>
                        <span role="alert">{t('discover.packageError')}</span>
                        <button className="pill" onClick={() => setRefresh((n) => n + 1)}>
                          {t('market.retry')}
                        </button>
                      </footer>
                    ) : (
                      <LoadingLabel>{t('discover.loading')}</LoadingLabel>
                    )
                  ) : (
                    <footer>
                      {done && (
                        <span className="discover-installed">
                          {t(kind === 'plugin' ? 'discover.installed' : 'discover.imported')}
                        </span>
                      )}
                      {skin ? (
                        <button
                          className="pill"
                          disabled={!!busy}
                          onClick={() => {
                            try {
                              chooseTheme(themes?.active === skin.id ? '' : skin.id);
                              setThemes(readThemes());
                            } catch {
                              showToast(t('discover.importError'), 'danger');
                            }
                          }}
                        >
                          {t(themes?.active === skin.id ? 'discover.restore' : 'discover.apply')}
                        </button>
                      ) : (
                        (!done || kind === 'idea') && (
                          <button
                            className="pill primary"
                            disabled={!!busy || !available}
                            onClick={() =>
                              void run(detail ? { item: detail, root: catalog.root } : card)
                            }
                          >
                            {busy === card.id ? (
                              <LoadingLabel>{t('discover.working')}</LoadingLabel>
                            ) : available ? (
                              action
                            ) : (
                              t('discover.viewOnly')
                            )}
                          </button>
                        )
                      )}
                    </footer>
                  )}
                </article>
              );
            })}
          </div>
          {results.controls}
        </>
      )}
      {confirm && (
        <Drawer
          title={t('discover.confirm')}
          placement="center"
          className="discover-confirm"
          onClose={close}
        >
          <div className="discover-confirm-body">
            <strong>
              {t(`discover.${kind}`)} ·{' '}
              {'item' in confirm ? confirm.item.copy[locale].title : confirm.id}
            </strong>
            <p>{t('discover.trust')}</p>
            <code>{'source' in confirm ? confirm.source : confirm.root}</code>
            {plugin && <PluginInfo item={plugin} />}
            {failure && <p role="alert">{failure}</p>}
            <footer>
              <button className="pill" disabled={!!busy} onClick={close}>
                {t('settings.petLibraryTools.cancel')}
              </button>
              <button className="pill primary" disabled={!!busy} onClick={() => void run(confirm)}>
                {busy ? <LoadingLabel>{t('discover.working')}</LoadingLabel> : action}
              </button>
            </footer>
          </div>
        </Drawer>
      )}
    </div>
  );
}
