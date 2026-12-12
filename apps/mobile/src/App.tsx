import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Linking, Platform, Settings, StyleSheet, View } from 'react-native';
import { BottomSheetModalProvider } from '@gorhom/bottom-sheet';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import {
  CHAT_ATTACHMENT_MAX_BYTES,
  CHAT_ATTACHMENT_MAX_PER_MESSAGE,
  type ChatAttachmentView,
  type ConversationArtifact,
  type Schedule,
  type SidechatSummary,
} from '@hi-harness/contracts';
import { chatAttachmentUploadPath } from '@hi-harness/client-sdk';
import { ActivityScreen } from './features/activity/ActivityScreen';
import { ArtifactPreviewScreen } from './features/artifacts/ArtifactPreviewScreen';
import type { ChatDemoMode } from './features/chat/fixtures';
import { LiveChatScreen, type PendingAttachmentChip } from './features/chat/LiveChatScreen';
import { NewSidechatSheet, SidechatActionsSheet } from './features/chat/SidechatSheets';
import { ConnectionFlowScreen } from './features/connection/ConnectionFlowScreen';
import { NavigationDrawer, type DrawerDestination } from './features/drawer/NavigationDrawer';
import { NotificationsScreen } from './features/notifications/NotificationsScreen';
import { SchedulesScreen } from './features/schedules/SchedulesScreen';
import { SettingsScreen } from './features/settings/SettingsScreen';
import { WorkScreen, type WorkTab } from './features/work/WorkScreen';
import { LocaleProvider, useLocale, type MobileLanguage } from './i18n/locale';
import { ChatCoordinatorProvider, useChatCoordinator } from './session/chat-coordinator';
import { ConnectionProvider, useConnection } from './session/connection-manager';
import { deletePreference, readPreference, writePreference } from './storage/profiles';
import { isPairingLink } from '@hi-harness/secure-transport/client';
import { ensureHubCryptoProvider } from './transport/hub-crypto';
import { hashPairUrl } from './state/app-state';
import { ThemeProvider, useTheme, type AppearancePreference } from './theme/theme';
import { UiWorkbenchScreen } from './workbench/UiWorkbenchScreen';

const LEGACY_PAIR_URL_PREF_KEY = 'last_initial_pair_url';
const HASHED_PAIR_URL_PREF_KEY = 'last_initial_pair_hash';

ensureHubCryptoProvider();

export interface MobileAppProps {
  readonly initialLanguage?: MobileLanguage;
  readonly initialAppearance?: AppearancePreference;
  readonly initialScreen?: 'main-chat' | 'workbench';
  readonly initialDrawerOpen?: boolean;
  readonly initialDemoMode?: ChatDemoMode;
}

type ActiveRoute =
  | { kind: 'main-chat' }
  | { kind: 'work'; tab?: WorkTab; goalId?: string | null; taskId?: string | null }
  | { kind: 'notifications' }
  | { kind: 'schedules'; schedule?: Schedule | null; returnTo?: 'main-chat' | 'work' }
  | { kind: 'settings'; subview?: 'root' | 'general' | 'account' | 'about' | 'output-rules' }
  | { kind: 'activity' }
  | { kind: 'artifact'; conversationId: string; artifact: ConversationArtifact }
  | { kind: 'workbench' };

function parseQueryParams(url: string): Readonly<Record<string, string>> {
  const queryIndex = url.indexOf('?');
  if (queryIndex < 0) return {};
  const result: Record<string, string> = {};
  for (const entry of url.slice(queryIndex + 1).split('&')) {
    const [rawKey, rawValue = ''] = entry.split('=');
    if (!rawKey) continue;
    try {
      result[decodeURIComponent(rawKey)] = decodeURIComponent(rawValue);
    } catch {
      // Ignore malformed query pairs.
    }
  }
  return result;
}

function AuthenticatedWorkspace({
  initialScreen = 'main-chat',
  initialDrawerOpen = false,
  initialDemoMode = 'default',
  devRouteRequest,
  onClearDevRoute,
  onOpenAddRuntime,
}: {
  initialScreen?: 'main-chat' | 'workbench';
  initialDrawerOpen?: boolean;
  initialDemoMode?: ChatDemoMode;
  devRouteRequest?: string | null;
  onClearDevRoute?: () => void;
  onOpenAddRuntime(): void;
}) {
  const { session } = useConnection();
  const { t } = useLocale();
  const {
    target,
    profiles: harnessProfiles,
    sidechats,
    goals,
    unreadNotifications,
    openMainChat,
    openGoalChat,
    openConversation,
    createSidechat,
    manageSidechats,
    refreshWorkspaceLists,
  } = useChatCoordinator();

  const [route, setRoute] = useState<ActiveRoute>(
    __DEV__ && initialScreen === 'workbench' ? { kind: 'workbench' } : { kind: 'main-chat' },
  );
  const [drawerOpen, setDrawerOpen] = useState(initialDrawerOpen);
  const [demoMode, setDemoMode] = useState<ChatDemoMode>(initialDemoMode);
  const [newSidechatOpen, setNewSidechatOpen] = useState(false);
  const [selectedSidechat, setSelectedSidechat] = useState<SidechatSummary | null>(null);

  // Pending chat attachments uploaded via Generic Runtime Attachment API
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachmentChip[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Clear pending attachments and upload errors when switching active scope or target conversation
  const targetKey =
    target.kind === 'main'
      ? 'main'
      : target.kind === 'goal'
        ? `goal:${target.goalId}`
        : target.conversationId;
  const composerKey = JSON.stringify([session?.epoch, session?.agentId, targetKey]);
  const pickerGeneration = useRef(0);
  useLayoutEffect(() => {
    setPendingAttachments([]);
    setUploadError(null);
    setUploadingAttachment(false);
    return () => {
      // Also invalidate pickers still open when leaving and returning to the same chat.
      pickerGeneration.current++;
    };
  }, [composerKey]);

  useEffect(() => {
    if (!devRouteRequest || !__DEV__) return;
    if (devRouteRequest === 'main-chat') setRoute({ kind: 'main-chat' });
    else if (devRouteRequest === 'work') setRoute({ kind: 'work', tab: 'goals' });
    else if (devRouteRequest === 'work-tasks') setRoute({ kind: 'work', tab: 'tasks' });
    else if (devRouteRequest === 'work-progress') setRoute({ kind: 'work', tab: 'progress' });
    else if (devRouteRequest === 'notifications') setRoute({ kind: 'notifications' });
    else if (devRouteRequest === 'schedules')
      setRoute({ kind: 'schedules', returnTo: 'main-chat' });
    else if (devRouteRequest === 'settings') setRoute({ kind: 'settings', subview: 'root' });
    else if (devRouteRequest === 'settings-general')
      setRoute({ kind: 'settings', subview: 'general' });
    else if (devRouteRequest === 'settings-output')
      setRoute({ kind: 'settings', subview: 'output-rules' });
    else if (devRouteRequest === 'activity') setRoute({ kind: 'activity' });
    else if (devRouteRequest === 'workbench') setRoute({ kind: 'workbench' });
    onClearDevRoute?.();
  }, [devRouteRequest, onClearDevRoute]);

  const uploadLocalUri = useCallback(
    async (generation: number, fileUri: string, filename: string, fileSize?: number | null) => {
      if (!session || generation !== pickerGeneration.current) return;
      setUploadError(null);
      if (pendingAttachments.length >= CHAT_ATTACHMENT_MAX_PER_MESSAGE) {
        setUploadError(
          t('chat.attachmentLimitReached', { count: String(CHAT_ATTACHMENT_MAX_PER_MESSAGE) }),
        );
        return;
      }
      if (typeof fileSize === 'number' && fileSize > CHAT_ATTACHMENT_MAX_BYTES) {
        setUploadError(t('chat.attachmentTooLarge'));
        return;
      }
      setUploadingAttachment(true);
      try {
        const res = await session.transport.uploadFile(chatAttachmentUploadPath(filename), fileUri);
        if (generation !== pickerGeneration.current) return;
        if (res.status >= 200 && res.status < 300 && res.bodyText) {
          const uploaded = JSON.parse(res.bodyText) as ChatAttachmentView;
          setPendingAttachments((prev) => [
            ...prev,
            {
              attachmentId: uploaded.attachmentId,
              name: uploaded.name,
              kind: uploaded.kind,
            },
          ]);
        } else {
          setUploadError(t('chat.attachmentFailed'));
        }
      } catch (error) {
        if (generation !== pickerGeneration.current) return;
        setUploadError(
          error instanceof Error && error.message ? error.message : t('chat.attachmentFailed'),
        );
      } finally {
        if (generation === pickerGeneration.current) setUploadingAttachment(false);
      }
    },
    [pendingAttachments.length, session, t],
  );

  const handlePickPhoto = useCallback(async () => {
    const generation = pickerGeneration.current;
    setUploadError(null);
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (generation !== pickerGeneration.current) return;
    if (!permission.granted) {
      setUploadError(t('chat.attachmentPermissionDenied'));
      return;
    }
    const picked = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 0.9,
    });
    if (picked.canceled || !picked.assets.length) return;
    const asset = picked.assets[0]!;
    const name = asset.fileName || `photo-${Date.now()}.jpg`;
    await uploadLocalUri(generation, asset.uri, name, asset.fileSize);
  }, [t, uploadLocalUri]);

  const handlePickFile = useCallback(async () => {
    const generation = pickerGeneration.current;
    setUploadError(null);
    const picked = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (picked.canceled || !picked.assets.length) return;
    const asset = picked.assets[0]!;
    await uploadLocalUri(generation, asset.uri, asset.name || 'attachment', asset.size);
  }, [uploadLocalUri]);

  const handleSelectDestination = (destination: DrawerDestination) => {
    if (destination === 'main-chat') {
      openMainChat();
      setRoute({ kind: 'main-chat' });
      return;
    }
    if (destination === 'work') {
      setRoute({ kind: 'work', tab: 'goals' });
      return;
    }
    if (destination === 'notifications') {
      setRoute({ kind: 'notifications' });
      return;
    }
    if (destination === 'settings') {
      setRoute({ kind: 'settings', subview: 'root' });
      return;
    }
    if (destination === 'workbench' && __DEV__) {
      setRoute({ kind: 'workbench' });
      return;
    }
  };

  const openDrawer = () => {
    void refreshWorkspaceLists();
    setDrawerOpen(true);
  };

  const drawerDestination: DrawerDestination =
    route.kind === 'work'
      ? 'work'
      : route.kind === 'notifications'
        ? 'notifications'
        : route.kind === 'settings' || route.kind === 'activity'
          ? 'settings'
          : route.kind === 'workbench'
            ? 'workbench'
            : 'main-chat';

  return (
    <View style={styles.root}>
      {__DEV__ && route.kind === 'workbench' ? (
        <UiWorkbenchScreen
          demoMode={demoMode}
          onChangeDemoMode={setDemoMode}
          onBackToChat={() => setRoute({ kind: 'main-chat' })}
        />
      ) : route.kind === 'work' ? (
        <WorkScreen
          initialTab={route.tab ?? 'goals'}
          initialGoalId={route.goalId ?? null}
          initialTaskId={route.taskId ?? null}
          onOpenDrawer={openDrawer}
          onOpenGoalChat={(goalId, title) => {
            openGoalChat(goalId, title);
            setRoute({ kind: 'main-chat' });
          }}
          onOpenSchedule={(schedule) => setRoute({ kind: 'schedules', schedule, returnTo: 'work' })}
        />
      ) : route.kind === 'notifications' ? (
        <NotificationsScreen
          onOpenDrawer={openDrawer}
          onOpenGoalChat={(goalId, title) => {
            openGoalChat(goalId, title);
            setRoute({ kind: 'main-chat' });
          }}
          onOpenConversation={(conversationId, title) => {
            openConversation(conversationId, title);
            setRoute({ kind: 'main-chat' });
          }}
          onOpenGoalDetails={(goalId) => setRoute({ kind: 'work', tab: 'goals', goalId })}
        />
      ) : route.kind === 'schedules' ? (
        <SchedulesScreen
          initialSchedule={route.schedule ?? null}
          onBack={() =>
            setRoute(
              route.returnTo === 'work' ? { kind: 'work', tab: 'goals' } : { kind: 'main-chat' },
            )
          }
          onOpenGoalDetails={(goalId) => setRoute({ kind: 'work', tab: 'goals', goalId })}
        />
      ) : route.kind === 'activity' ? (
        <ActivityScreen
          onBack={() => setRoute({ kind: 'settings', subview: 'root' })}
          onOpenGoalDetails={(goalId) => setRoute({ kind: 'work', tab: 'goals', goalId })}
        />
      ) : route.kind === 'settings' ? (
        <SettingsScreen
          initialView={route.subview ?? 'root'}
          onOpenDrawer={openDrawer}
          onOpenActivity={() => setRoute({ kind: 'activity' })}
          onOpenAddRuntime={onOpenAddRuntime}
        />
      ) : route.kind === 'artifact' ? (
        <ArtifactPreviewScreen
          conversationId={route.conversationId}
          artifact={route.artifact}
          onBack={() => setRoute({ kind: 'main-chat' })}
        />
      ) : (
        <LiveChatScreen
          key={composerKey}
          covered={drawerOpen || newSidechatOpen || Boolean(selectedSidechat)}
          onOpenDrawer={openDrawer}
          onOpenSchedules={() => setRoute({ kind: 'schedules', returnTo: 'main-chat' })}
          onOpenArtifact={(conversationId, artifact) =>
            setRoute({ kind: 'artifact', conversationId, artifact })
          }
          onPickPhoto={() => void handlePickPhoto()}
          onPickFile={() => void handlePickFile()}
          pendingAttachments={pendingAttachments}
          onRemovePendingAttachment={(id) => {
            setPendingAttachments((prev) => prev.filter((item) => item.attachmentId !== id));
            setUploadError(null);
          }}
          uploadingAttachment={uploadingAttachment}
          uploadError={uploadError}
        />
      )}

      <NavigationDrawer
        open={drawerOpen}
        activeDestination={drawerDestination}
        activeChatTarget={target}
        goals={goals}
        sidechats={sidechats}
        unreadNotifications={unreadNotifications}
        onClose={() => setDrawerOpen(false)}
        onSelectDestination={handleSelectDestination}
        onSelectGoalChat={(goal) => {
          openGoalChat(goal.goalId, goal.title);
          setRoute({ kind: 'main-chat' });
        }}
        onSelectSidechat={(item) => {
          openConversation(item.conversationId, item.title);
          setRoute({ kind: 'main-chat' });
        }}
        onNewSidechat={() => setNewSidechatOpen(true)}
        onOpenSidechatActions={(item) => setSelectedSidechat(item)}
      />

      <NewSidechatSheet
        visible={newSidechatOpen}
        profiles={harnessProfiles}
        onClose={() => setNewSidechatOpen(false)}
        onCreate={async (profileId) => {
          await createSidechat(profileId);
          setRoute({ kind: 'main-chat' });
        }}
      />

      <SidechatActionsSheet
        session={selectedSidechat}
        folders={sidechats?.folders ?? []}
        onClose={() => setSelectedSidechat(null)}
        onRename={async (conversationId, name) => {
          await manageSidechats({ action: 'rename', conversationId, name });
        }}
        onMoveToFolder={async (conversationId, folderId) => {
          await manageSidechats({ action: 'move', conversationId, folderId });
        }}
        onToggleArchive={async (conversationId, archived) => {
          await manageSidechats({ action: 'archive', conversationId, archived });
        }}
      />
    </View>
  );
}

function MobileShell({
  initialScreen = 'main-chat',
  initialDrawerOpen = false,
  initialDemoMode = 'default',
}: {
  initialScreen?: 'main-chat' | 'workbench';
  initialDrawerOpen?: boolean;
  initialDemoMode?: ChatDemoMode;
}) {
  const { mode, setPreference } = useTheme();
  const { setLanguage } = useLocale();
  const { phase, session, isOfflineBrowsing, pairWithUri } = useConnection();

  const [workbenchFromAuth, setWorkbenchFromAuth] = useState(
    __DEV__ && initialScreen === 'workbench',
  );
  const [demoMode, setDemoMode] = useState<ChatDemoMode>(initialDemoMode);
  const [addingRuntime, setAddingRuntime] = useState(false);
  const [devRouteRequest, setDevRouteRequest] = useState<string | null>(null);

  useEffect(() => {
    // Clean up any legacy plaintext pairing deep-link preference from earlier builds (B11)
    deletePreference(LEGACY_PAIR_URL_PREF_KEY);

    const recordAndPairIfFresh = (pairUri: string, isInitialLaunch: boolean) => {
      const digest = hashPairUrl(pairUri);
      if (isInitialLaunch && readPreference(HASHED_PAIR_URL_PREF_KEY) === digest) {
        return;
      }
      writePreference(HASHED_PAIR_URL_PREF_KEY, digest);
      setAddingRuntime(false);
      setWorkbenchFromAuth(false);
      void pairWithUri(pairUri);
    };

    const handleUrl = (url: string | null, isInitialLaunch: boolean) => {
      if (!url) return;
      if (isPairingLink(url)) {
        recordAndPairIfFresh(url, isInitialLaunch);
        return;
      }
      if (!__DEV__) return;
      const params = parseQueryParams(url);
      if (url.startsWith('hiharness:') && params.pair && isPairingLink(params.pair)) {
        recordAndPairIfFresh(params.pair, isInitialLaunch);
        return;
      }
      if (params.lang === 'en' || params.lang === 'zh-CN') setLanguage(params.lang);
      if (params.theme === 'light' || params.theme === 'dark' || params.theme === 'system') {
        setPreference(params.theme);
      }
      if (params.screen === 'workbench') {
        setWorkbenchFromAuth(true);
        setDevRouteRequest('workbench');
      } else if (params.screen) {
        setWorkbenchFromAuth(false);
        setDevRouteRequest(params.screen);
      }
      if (params.mode === 'default' || params.mode === 'running' || params.mode === 'approval') {
        setDemoMode(params.mode);
      }
    };
    void Linking.getInitialURL().then((url) => handleUrl(url, true));
    if (__DEV__ && Platform.OS === 'ios') {
      const devUrl = Settings.get('hhDevUrl');
      if (typeof devUrl === 'string' && devUrl.trim()) {
        Settings.set({ hhDevUrl: '' });
        handleUrl(devUrl.trim(), false);
      }
    }
    const sub = Linking.addEventListener('url', ({ url }) => handleUrl(url, false));
    return () => sub.remove();
  }, [pairWithUri, setLanguage, setPreference]);

  const isAuthenticatedShell = (phase === 'connected' && session !== null) || isOfflineBrowsing;

  if (__DEV__ && workbenchFromAuth && !isAuthenticatedShell) {
    return (
      <View style={styles.root}>
        <StatusBar
          style={mode === 'dark' ? 'light' : 'dark'}
          translucent
          backgroundColor="transparent"
        />
        <UiWorkbenchScreen
          demoMode={demoMode}
          onChangeDemoMode={setDemoMode}
          onBackToChat={() => setWorkbenchFromAuth(false)}
        />
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <StatusBar
        style={mode === 'dark' ? 'light' : 'dark'}
        translucent
        backgroundColor="transparent"
      />
      {isAuthenticatedShell && !addingRuntime ? (
        <ChatCoordinatorProvider>
          <AuthenticatedWorkspace
            initialScreen={initialScreen}
            initialDrawerOpen={initialDrawerOpen}
            initialDemoMode={demoMode}
            devRouteRequest={devRouteRequest}
            onClearDevRoute={() => setDevRouteRequest(null)}
            onOpenAddRuntime={() => setAddingRuntime(true)}
          />
        </ChatCoordinatorProvider>
      ) : (
        <ConnectionFlowScreen
          onCancelAdding={addingRuntime ? () => setAddingRuntime(false) : undefined}
          onOpenWorkbench={__DEV__ ? () => setWorkbenchFromAuth(true) : undefined}
        />
      )}
    </View>
  );
}

export function App({
  initialLanguage,
  initialAppearance,
  initialScreen = 'main-chat',
  initialDrawerOpen = false,
  initialDemoMode = 'default',
}: MobileAppProps) {
  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <ThemeProvider {...(initialAppearance ? { initialPreference: initialAppearance } : {})}>
          <LocaleProvider {...(initialLanguage ? { initialLanguage } : {})}>
            <ConnectionProvider>
              <BottomSheetModalProvider>
                <MobileShell
                  initialScreen={initialScreen}
                  initialDrawerOpen={initialDrawerOpen}
                  initialDemoMode={initialDemoMode}
                />
              </BottomSheetModalProvider>
            </ConnectionProvider>
          </LocaleProvider>
        </ThemeProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

export const MobileApp = App;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
});

export default App;
