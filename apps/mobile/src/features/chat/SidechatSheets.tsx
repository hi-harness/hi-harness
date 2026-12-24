import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';
import type {
  ChatProfile,
  MessageReference,
  SessionReferenceItem,
  SessionReferenceSource,
  SidechatFolder,
  SidechatSummary,
} from '@hi-harness/contracts';
import { useTheme } from '../../theme/theme';
import { useLocale } from '../../i18n/locale';
import {
  AppBottomSheet,
  Button,
  EmptyState,
  ErrorState,
  ListRow,
  LoadingState,
  SearchField,
  TextField,
} from '../../ui';
import { harnessSubtitle, sanitizeReferenceTitle } from './chat-projection';

export function NewSidechatSheet({
  visible,
  profiles,
  onClose,
  onCreate,
}: {
  visible: boolean;
  profiles: readonly ChatProfile[];
  onClose(): void;
  onCreate(profileId: string): Promise<void>;
}) {
  const { theme } = useTheme();
  const { t } = useLocale();
  const [selectedId, setSelectedId] = useState<string>('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      const ready = profiles.find((p) => p.availability === 'ready') ?? profiles[0];
      setSelectedId(ready?.profileId ?? '');
      setCreateError(null);
    }
  }, [profiles, visible]);

  const handleCreate = async () => {
    if (!selectedId || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      await onCreate(selectedId);
      onClose();
    } catch (error) {
      setCreateError(
        error instanceof Error && error.message ? error.message : t('chat.sidechat.createFailed'),
      );
    } finally {
      setCreating(false);
    }
  };

  return (
    <AppBottomSheet visible={visible} title={t('chat.sidechat.new')} onClose={onClose}>
      <View style={styles.content}>
        <Text style={[theme.typography.subtext, { color: theme.colors.inkMuted }]}>
          {t('chat.sidechat.chooseHarness')}
        </Text>
        <View style={styles.listBox}>
          {profiles.map((profile, idx) => (
            <ListRow
              key={profile.profileId}
              title={profile.kind}
              subtitle={harnessSubtitle(profile)}
              icon="harness"
              selected={selectedId === profile.profileId}
              showDivider={idx < profiles.length - 1}
              onPress={() => {
                setSelectedId(profile.profileId);
                setCreateError(null);
              }}
            />
          ))}
        </View>
        {createError ? (
          <View
            style={[
              styles.errorBanner,
              {
                backgroundColor: theme.colors.dangerSoft,
                borderRadius: theme.radius.md,
                padding: theme.spacing.sm,
              },
            ]}
          >
            <Text style={[theme.typography.meta, { color: theme.colors.danger }]}>
              {createError}
            </Text>
          </View>
        ) : null}
        <View style={styles.footer}>
          <Button
            label={t('chat.sidechat.create')}
            variant="primary"
            fullWidth
            disabled={!selectedId || creating}
            onPress={() => void handleCreate()}
          />
        </View>
      </View>
    </AppBottomSheet>
  );
}

export function SidechatActionsSheet({
  session,
  folders,
  onClose,
  onRename,
  onMoveToFolder,
  onToggleArchive,
}: {
  session: SidechatSummary | null;
  folders: readonly SidechatFolder[];
  onClose(): void;
  onRename(conversationId: string, name: string): Promise<void>;
  onMoveToFolder(conversationId: string, folderId: string | null): Promise<void>;
  onToggleArchive(conversationId: string, archived: boolean): Promise<void>;
}) {
  const { t } = useLocale();
  const { theme } = useTheme();
  const [mode, setMode] = useState<'menu' | 'rename' | 'move'>('menu');
  const [nameInput, setNameInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const action = useRef<symbol | null>(null);

  useLayoutEffect(() => {
    setMode('menu');
    setNameInput(session?.title ?? '');
    setFailed(false);
    setBusy(false);
    return () => {
      action.current = null;
    };
  }, [session]);

  if (!session) return null;

  const dismiss = () => {
    action.current = null;
    onClose();
  };
  const runAction = async (save: () => Promise<void>) => {
    if (action.current) return;
    const request = Symbol();
    action.current = request;
    setBusy(true);
    setFailed(false);
    try {
      await save();
    } catch {
      if (action.current === request) {
        action.current = null;
        setBusy(false);
        setFailed(true);
      }
      return;
    }
    if (action.current === request) dismiss();
  };

  const openEditor = (editor: 'rename' | 'move') => {
    setFailed(false);
    setMode(editor);
  };
  const move = (folderId: string | null) =>
    runAction(() => onMoveToFolder(session.conversationId, folderId));

  const currentFolderName =
    folders.find((f) => f.id === session.folderId)?.name ?? t('chat.sidechat.rootFolder');

  const sheetTitle =
    mode === 'rename'
      ? t('chat.sidechat.renameTitle')
      : mode === 'move'
        ? t('chat.sidechat.moveToFolder')
        : session.title;

  return (
    <AppBottomSheet visible title={sheetTitle} onClose={dismiss}>
      {failed ? (
        <Text
          accessibilityRole="alert"
          style={[theme.typography.meta, { color: theme.colors.danger }]}
        >
          {t('common.saveFailed')}
        </Text>
      ) : null}
      {mode === 'menu' ? (
        <View style={styles.menuList}>
          <ListRow
            title={t('chat.sidechat.rename')}
            icon="edit"
            showChevron
            showDivider
            onPress={busy ? undefined : () => openEditor('rename')}
          />
          <ListRow
            title={t('chat.sidechat.moveToFolder')}
            subtitle={currentFolderName}
            icon="folder"
            showChevron
            showDivider
            onPress={busy ? undefined : () => openEditor('move')}
          />
          <ListRow
            title={session.archived ? t('chat.sidechat.unarchive') : t('chat.sidechat.archive')}
            icon="archive"
            onPress={
              busy
                ? undefined
                : () =>
                    void runAction(() => onToggleArchive(session.conversationId, !session.archived))
            }
          />
        </View>
      ) : mode === 'rename' ? (
        <View style={styles.content}>
          <TextField
            label={t('chat.sidechat.nameLabel')}
            disabled={busy}
            value={nameInput}
            onChangeText={setNameInput}
            autoFocus
          />
          <View style={styles.footer}>
            <Button
              label={t('common.save')}
              variant="primary"
              fullWidth
              disabled={!nameInput.trim() || busy}
              onPress={() =>
                void runAction(() => onRename(session.conversationId, nameInput.trim()))
              }
            />
          </View>
        </View>
      ) : (
        <View style={styles.menuList}>
          <ListRow
            title={t('chat.sidechat.rootFolder')}
            icon="folder"
            selected={session.folderId === null}
            showDivider={folders.length > 0}
            onPress={busy ? undefined : () => void move(null)}
          />
          {folders.map((folder, idx) => (
            <ListRow
              key={folder.id}
              title={folder.name}
              icon="folder"
              selected={session.folderId === folder.id}
              showDivider={idx < folders.length - 1}
              onPress={busy ? undefined : () => void move(folder.id)}
            />
          ))}
        </View>
      )}
    </AppBottomSheet>
  );
}

export function ReferenceChatSheet({
  visible,
  onClose,
  loadSources,
  listSessions,
  prepareReference,
  onPickReference,
}: {
  visible: boolean;
  onClose(): void;
  loadSources(): Promise<SessionReferenceSource[]>;
  listSessions(sourceId: string, query?: string): Promise<SessionReferenceItem[]>;
  prepareReference(sourceId: string, id: string): Promise<MessageReference | null>;
  onPickReference(ref: MessageReference): void;
}) {
  const { theme } = useTheme();
  const { t } = useLocale();
  const [sources, setSources] = useState<SessionReferenceSource[]>([]);
  const [activeSourceId, setActiveSourceId] = useState<string>('');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<SessionReferenceItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [preparingId, setPreparingId] = useState<string | null>(null);
  const [prepareError, setPrepareError] = useState<{
    item: SessionReferenceItem;
    message: string;
  } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const selection = useRef<symbol | null>(null);

  useLayoutEffect(() => {
    setPreparingId(null);
    setPrepareError(null);
    return () => {
      selection.current = null;
    };
  }, [visible, activeSourceId, query]);

  useEffect(() => {
    if (!visible) {
      setSources([]);
      setActiveSourceId('');
      setItems([]);
      setQuery('');
      return;
    }
    if (activeSourceId) return;
    let active = true;
    setLoading(true);
    setLoadError(null);
    void loadSources()
      .then((list) => {
        if (!active) return;
        setSources(list);
        setActiveSourceId(list[0]?.id ?? '');
        if (!list.length) setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setLoadError(t('common.loadError'));
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activeSourceId, loadSources, reloadNonce, t, visible]);

  // One owner for both the initial list and searches. A source or query change
  // retires the previous request before the next debounce interval starts.
  useLayoutEffect(() => {
    if (!visible || !activeSourceId) return;
    let active = true;
    setItems([]);
    setLoading(true);
    setLoadError(null);
    const timer = setTimeout(
      () => {
        void listSessions(activeSourceId, query)
          .then((nextItems) => {
            if (active) setItems(nextItems);
          })
          .catch(() => {
            if (active) setLoadError(t('common.loadError'));
          })
          .finally(() => {
            if (active) setLoading(false);
          });
      },
      query ? 220 : 0,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [activeSourceId, listSessions, query, reloadNonce, t, visible]);

  const cancelSelection = () => {
    selection.current = null;
  };
  const dismiss = () => {
    cancelSelection();
    onClose();
  };
  const handleSelect = async (item: SessionReferenceItem) => {
    if (!visible || !activeSourceId || selection.current) return;
    const request = Symbol();
    selection.current = request;
    setPreparingId(item.id);
    setPrepareError(null);
    try {
      const prepared = await prepareReference(activeSourceId, item.id);
      if (selection.current !== request) return;
      if (prepared) {
        onPickReference(prepared);
        dismiss();
      } else {
        setPrepareError({ item, message: t('chat.reference.prepareFailed') });
      }
    } catch {
      if (selection.current === request) {
        setPrepareError({ item, message: t('chat.reference.prepareFailed') });
      }
    } finally {
      if (selection.current === request) {
        selection.current = null;
        setPreparingId(null);
      }
    }
  };

  return (
    <AppBottomSheet
      visible={visible}
      title={t('chat.sheet.referenceChat')}
      onClosing={cancelSelection}
      onClose={dismiss}
    >
      <View style={styles.content}>
        <SearchField
          value={query}
          onChangeText={setQuery}
          placeholder={t('chat.sheet.searchChats')}
        />
        {sources.length > 1 ? (
          <View style={styles.sourceTabs}>
            {sources.map((src) => (
              <Button
                key={src.id}
                label={src.label}
                size="pill-sm"
                variant={activeSourceId === src.id ? 'primary' : 'secondary'}
                onPress={() => setActiveSourceId(src.id)}
              />
            ))}
          </View>
        ) : null}
        {prepareError ? (
          <View
            style={[
              styles.errorBanner,
              {
                backgroundColor: theme.colors.dangerSoft,
                borderRadius: theme.radius.md,
                padding: theme.spacing.sm,
                gap: theme.spacing.xs,
              },
            ]}
          >
            <Text style={[theme.typography.meta, { color: theme.colors.danger }]}>
              {prepareError.message}
            </Text>
            <Button
              label={t('common.retry')}
              size="pill-sm"
              variant="secondary"
              disabled={preparingId !== null}
              onPress={() => void handleSelect(prepareError.item)}
            />
          </View>
        ) : null}
        <ScrollView style={styles.refScroll}>
          {loading ? (
            <LoadingState />
          ) : loadError && items.length === 0 ? (
            <ErrorState message={loadError} onRetry={() => setReloadNonce((n) => n + 1)} />
          ) : items.length === 0 ? (
            <EmptyState icon="reference-chat" title={t('common.empty')} />
          ) : (
            items.map((item, idx) => (
              <ListRow
                key={item.id}
                title={sanitizeReferenceTitle(item.title, item.id)}
                subtitle={item.project?.name}
                icon="reference-chat"
                showDivider={idx < items.length - 1}
                trailing={
                  preparingId === item.id ? (
                    <ActivityIndicator size="small" color={theme.colors.inkMuted} />
                  ) : undefined
                }
                onPress={() => void handleSelect(item)}
              />
            ))
          )}
        </ScrollView>
      </View>
    </AppBottomSheet>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: 20,
    paddingBottom: 14,
    gap: 12,
  },
  menuList: {
    paddingBottom: 10,
  },
  hint: {
    fontSize: 13.5,
  },
  listBox: {
    marginHorizontal: -20,
  },
  footer: {
    marginTop: 6,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  input: {
    height: 46,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 14,
    fontSize: 15,
  },
  sourceTabs: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  refScroll: {
    maxHeight: 300,
    marginHorizontal: -20,
  },
  errorBanner: {
    alignItems: 'flex-start',
  },
});
