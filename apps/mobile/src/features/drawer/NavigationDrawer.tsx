import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { GoalSummary, SidechatSummary, SidechatWorkspace } from '@hi-harness/contracts';
import { useLocale } from '../../i18n/locale';
import { useTheme } from '../../theme/theme';
import { Divider, HaiAvatar, IconButton, ListRow, MobileIcon, SectionHeader } from '../../ui';
import type { ActiveChatTarget } from '../../session/chat-coordinator';

export type DrawerDestination = 'main-chat' | 'work' | 'notifications' | 'settings' | 'workbench';

export function NavigationDrawer({
  open,
  activeDestination,
  activeChatTarget,
  goals = [],
  sidechats = null,
  unreadNotifications = 0,
  onClose,
  onSelectDestination,
  onSelectGoalChat,
  onSelectSidechat,
  onNewSidechat,
  onOpenSidechatActions,
}: {
  open: boolean;
  activeDestination: DrawerDestination;
  activeChatTarget?: ActiveChatTarget | undefined;
  goals?: readonly GoalSummary[] | undefined;
  sidechats?: SidechatWorkspace | null | undefined;
  unreadNotifications?: number | undefined;
  onClose: () => void;
  onSelectDestination: (destination: DrawerDestination) => void;
  onSelectGoalChat?: ((goal: GoalSummary) => void) | undefined;
  onSelectSidechat?: ((session: SidechatSummary) => void) | undefined;
  onNewSidechat?: (() => void) | undefined;
  onOpenSidechatActions?: ((session: SidechatSummary) => void) | undefined;
}) {
  const { theme } = useTheme();
  const { t } = useLocale();
  const insets = useSafeAreaInsets();
  const { width: screenWidth } = useWindowDimensions();
  const drawerWidth = Math.min(
    Math.round(screenWidth * theme.metrics.drawerWidthRatio),
    theme.metrics.drawerMaxWidth,
  );

  const [mounted, setMounted] = useState(open);
  const [goalsCollapsed, setGoalsCollapsed] = useState(false);
  const [sideChatsCollapsed, setSideChatsCollapsed] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});

  const progress = useSharedValue(open ? 1 : 0);

  useEffect(() => {
    if (open) {
      setMounted(true);
      progress.value = withTiming(1, {
        duration: 220,
        easing: Easing.out(Easing.cubic),
        reduceMotion: ReduceMotion.Never,
      });
    } else {
      progress.value = withTiming(0, {
        duration: 190,
        easing: Easing.in(Easing.cubic),
        reduceMotion: ReduceMotion.Never,
      });
      const timer = setTimeout(() => setMounted(false), 200);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [open, progress]);

  const backdropStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
  }));

  const drawerStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: (progress.value - 1) * drawerWidth }],
  }));

  if (!mounted) return null;

  const activeSidechats = (sidechats?.sessions ?? []).filter((s) => !s.archived);
  const archivedSidechats = (sidechats?.sessions ?? []).filter((s) => s.archived);
  const folders = sidechats?.folders ?? [];
  const rootSidechats = activeSidechats.filter((s) => !s.folderId);

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents={open ? 'auto' : 'none'}>
      <Animated.View
        style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.backdrop }, backdropStyle]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('nav.closeDrawer')}
          style={StyleSheet.absoluteFill}
          onPress={onClose}
        />
      </Animated.View>

      <Animated.View
        style={[
          styles.drawer,
          {
            width: drawerWidth,
            backgroundColor: theme.colors.drawerCanvas,
            paddingTop: insets.top + 8,
            paddingBottom: Math.max(insets.bottom, 12),
          },
          drawerStyle,
        ]}
      >
        <View style={styles.brandRow}>
          <View style={styles.brandLeft}>
            <HaiAvatar size={30} />
            <Text style={[theme.typography.brandTitle, { color: theme.colors.inkStrong }]}>
              {t('brand')}
            </Text>
          </View>
          <IconButton
            icon="sidebar-close"
            accessibilityLabel={t('nav.closeDrawer')}
            size={19}
            color={theme.colors.inkSecondary}
            onPress={onClose}
          />
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          <ListRow
            icon="chat"
            title={t('nav.mainChat')}
            active={
              activeDestination === 'main-chat' &&
              (!activeChatTarget || activeChatTarget.kind === 'main')
            }
            compact
            onPress={() => {
              onSelectDestination('main-chat');
              onClose();
            }}
          />
          <ListRow
            icon="work"
            title={t('nav.work')}
            active={activeDestination === 'work'}
            compact
            onPress={() => {
              onSelectDestination('work');
              onClose();
            }}
          />
          <ListRow
            icon="bell"
            title={t('nav.notifications')}
            trailingText={unreadNotifications > 0 ? String(unreadNotifications) : undefined}
            active={activeDestination === 'notifications'}
            compact
            onPress={() => {
              onSelectDestination('notifications');
              onClose();
            }}
          />

          {goals.length > 0 ? (
            <>
              <SectionHeader
                label={t('nav.goalChats')}
                collapsible
                collapsed={goalsCollapsed}
                onToggleCollapse={() => setGoalsCollapsed((value) => !value)}
              />
              {!goalsCollapsed
                ? goals.map((goal) => (
                    <ListRow
                      key={goal.goalId}
                      title={goal.title}
                      active={
                        activeDestination === 'main-chat' &&
                        activeChatTarget?.kind === 'goal' &&
                        activeChatTarget.goalId === goal.goalId
                      }
                      compact
                      onPress={() => {
                        onSelectGoalChat?.(goal);
                        onClose();
                      }}
                    />
                  ))
                : null}
            </>
          ) : null}

          <SectionHeader
            label={t('nav.sideChats')}
            collapsible
            collapsed={sideChatsCollapsed}
            onToggleCollapse={() => setSideChatsCollapsed((value) => !value)}
            onAdd={() => {
              onClose();
              onNewSidechat?.();
            }}
            addAccessibilityLabel={t('chat.sidechat.new')}
          />

          {!sideChatsCollapsed ? (
            <>
              {rootSidechats.map((item) => (
                <ListRow
                  key={item.conversationId}
                  title={item.title}
                  active={
                    activeDestination === 'main-chat' &&
                    activeChatTarget?.kind === 'conversation' &&
                    activeChatTarget.conversationId === item.conversationId
                  }
                  compact
                  trailing={
                    onOpenSidechatActions ? (
                      <IconButton
                        icon="more"
                        size={16}
                        color={theme.colors.inkMuted}
                        accessibilityLabel={t('chat.sidechat.actions')}
                        onPress={() => onOpenSidechatActions(item)}
                      />
                    ) : undefined
                  }
                  onPress={() => {
                    onSelectSidechat?.(item);
                    onClose();
                  }}
                />
              ))}

              {folders.map((folder) => {
                const inFolder = activeSidechats.filter((s) => s.folderId === folder.id);
                const openFolder = Boolean(expandedFolders[folder.id]);
                return (
                  <View key={folder.id}>
                    <ListRow
                      icon="folder"
                      title={folder.name}
                      trailingText={inFolder.length > 0 ? String(inFolder.length) : undefined}
                      compact
                      onPress={() =>
                        setExpandedFolders((prev) => ({ ...prev, [folder.id]: !openFolder }))
                      }
                    />
                    {openFolder
                      ? inFolder.map((item) => (
                          <View key={item.conversationId} style={styles.folderIndent}>
                            <ListRow
                              title={item.title}
                              active={
                                activeDestination === 'main-chat' &&
                                activeChatTarget?.kind === 'conversation' &&
                                activeChatTarget.conversationId === item.conversationId
                              }
                              compact
                              trailing={
                                onOpenSidechatActions ? (
                                  <IconButton
                                    icon="more"
                                    size={16}
                                    color={theme.colors.inkMuted}
                                    accessibilityLabel={t('chat.sidechat.actions')}
                                    onPress={() => onOpenSidechatActions(item)}
                                  />
                                ) : undefined
                              }
                              onPress={() => {
                                onSelectSidechat?.(item);
                                onClose();
                              }}
                            />
                          </View>
                        ))
                      : null}
                  </View>
                );
              })}

              {archivedSidechats.length > 0 ? (
                <>
                  <Pressable
                    onPress={() => setShowArchived((prev) => !prev)}
                    style={styles.archivedToggle}
                    accessibilityRole="button"
                  >
                    <Text style={[styles.archivedToggleText, { color: theme.colors.inkMuted }]}>
                      {showArchived ? t('nav.hideArchived') : t('nav.showArchived')}
                    </Text>
                    <MobileIcon
                      name={showArchived ? 'chevron-down' : 'chevron-right'}
                      size={13}
                      color={theme.colors.inkMuted}
                    />
                  </Pressable>
                  {showArchived
                    ? archivedSidechats.map((item) => (
                        <ListRow
                          key={item.conversationId}
                          icon="archive"
                          title={item.title}
                          subtitle={t('nav.archived')}
                          compact
                          trailing={
                            onOpenSidechatActions ? (
                              <IconButton
                                icon="more"
                                size={16}
                                color={theme.colors.inkMuted}
                                accessibilityLabel={t('chat.sidechat.archivedActions')}
                                onPress={() => onOpenSidechatActions(item)}
                              />
                            ) : undefined
                          }
                          onPress={() => {
                            onSelectSidechat?.(item);
                            onClose();
                          }}
                        />
                      ))
                    : null}
                </>
              ) : null}
            </>
          ) : null}
        </ScrollView>

        <View style={styles.footer}>
          <Divider />
          <ListRow
            icon="settings"
            title={t('nav.settings')}
            active={activeDestination === 'settings'}
            compact
            onPress={() => {
              onSelectDestination('settings');
              onClose();
            }}
          />
          {__DEV__ ? (
            <ListRow
              icon="workbench"
              title={t('nav.workbench')}
              active={activeDestination === 'workbench'}
              compact
              onPress={() => {
                onSelectDestination('workbench');
                onClose();
              }}
            />
          ) : null}
        </View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  drawer: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    paddingHorizontal: 10,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 8,
    paddingBottom: 14,
  },
  brandLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: 16,
  },
  folderIndent: {
    paddingLeft: 18,
  },
  archivedToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  archivedToggleText: {
    fontSize: 12.5,
  },
  footer: {
    paddingTop: 6,
    gap: 2,
  },
});
