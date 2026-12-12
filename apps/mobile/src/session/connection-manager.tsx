import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AppState, Platform, type AppStateStatus } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import type { AgentView } from '@hi-harness/contracts';
import {
  GatewayClientError,
  createDeviceClient,
  loginDevice,
  pairWithTicket,
} from '@hi-harness/client-sdk';
import {
  DirectTlsError,
  clearAllDirectTlsSessions,
  createAuthenticatedTransport,
  createDirectTlsFetch,
  parseDirectUrl,
  type DirectTlsTrust,
  type MobileAuthenticatedTransport,
} from '../transport/direct-tls';
import { parseMobilePairingUri, type Identity } from '@hi-harness/secure-transport/client';
import { createMobileEncryptedTransport, pairEncryptedMobileDevice } from '../transport/encrypted';
import {
  deleteDeviceToken,
  loadDeviceToken,
  saveDeviceToken,
  deleteHubDeviceIdentity,
  loadHubDeviceIdentity,
  saveHubDeviceIdentity,
} from '../storage/credentials';
import {
  bindEncryptedProfile,
  clearScopedStorageForAccount,
  deleteSavedProfile,
  getActiveSavedProfile,
  listSavedProfiles,
  profileIdFor,
  setActiveSavedProfile,
  updateProfileActiveAgent,
  upsertSavedProfile,
  type SavedRuntimeProfile,
} from '../storage/profiles';
import { MobileAppStateStore, type ConnectionProfileRecord } from '../state/app-state';

function toProfileRecord(profile: SavedRuntimeProfile, agentId: string): ConnectionProfileRecord {
  return {
    profileId: profile.profileId,
    runtimeId: profile.runtimeId,
    hostName: profile.hostName,
    endpoint: profile.endpoint,
    ...('hostId' in profile
      ? {
          transportKind: profile.transportKind,
          ...(profile.tlsFingerprintSha256
            ? { tlsFingerprintSha256: profile.tlsFingerprintSha256 }
            : {}),
          hostId: profile.hostId,
          ...(profile.keyId ? { keyId: profile.keyId } : {}),
          ...(profile.encryptedRoutes ? { encryptedRoutes: profile.encryptedRoutes } : {}),
          hostSignPublic: profile.hostSignPublic,
          hostDhPublic: profile.hostDhPublic,
        }
      : {
          transportKind: 'direct' as const,
          trustMode: profile.trustMode,
          ...(profile.tlsFingerprintSha256
            ? { tlsFingerprintSha256: profile.tlsFingerprintSha256 }
            : {}),
        }),
    accountId: profile.accountId,
    accountEmail: profile.accountEmail,
    deviceId: profile.deviceId,
    lastAgentId: agentId,
  };
}

export type ConnectionPhase =
  | 'booting'
  | 'unauthenticated'
  | 'connecting'
  | 'connected'
  | 'failed'
  | 'expired';

export interface ActiveSessionContext {
  readonly profile: SavedRuntimeProfile;
  readonly token?: string;
  readonly agentId: string;
  readonly agents: readonly AgentView[];
  readonly transport: MobileAuthenticatedTransport;
  readonly epoch: number;
  readonly attempt: number;
}

export interface ConnectionFailure {
  readonly kind: 'network' | 'tls' | 'auth' | 'pairing' | 'unknown';
  readonly message: string;
  readonly endpoint?: string;
}

interface LastAttempt {
  readonly type: 'restore' | 'pair' | 'manual';
  readonly profileId?: string;
  readonly uri?: string;
  readonly baseUrl?: string;
  readonly username?: string;
  readonly password?: string;
  readonly existingProfile?: SavedRuntimeProfile;
}

export interface ConnectionContextValue {
  readonly phase: ConnectionPhase;
  readonly session: ActiveSessionContext | null;
  readonly activeProfile: SavedRuntimeProfile | null;
  readonly profiles: readonly SavedRuntimeProfile[];
  readonly connectingHostLabel: string | null;
  readonly failure: ConnectionFailure | null;
  readonly appState: MobileAppStateStore;
  pairWithUri(uri: string): Promise<boolean>;
  loginManually(input: {
    baseUrl: string;
    username: string;
    password: string;
    existingProfile?: SavedRuntimeProfile | undefined;
  }): Promise<boolean>;
  switchProfile(profileId: string): Promise<void>;
  removeProfile(profileId: string): Promise<void>;
  selectAgent(agentId: string): Promise<void>;
  refreshAgents(): Promise<void>;
  signOut(): Promise<void>;
  retryLastConnection(): Promise<void>;
  cancelConnecting(): void;
  enterOfflineMode(): void;
  handleAuthInvalidated(source: ActiveSessionContext, reason?: string): Promise<void>;
  readonly isOfflineBrowsing: boolean;
  readonly isNetworkOnline: boolean;
  readonly foregroundCount: number;
}

const ConnectionContext = createContext<ConnectionContextValue | null>(null);

function detectDevicePlatform(): 'ios' | 'android' {
  return Platform.OS === 'ios' ? 'ios' : 'android';
}

function defaultDeviceName(): string {
  return Platform.OS === 'ios' ? 'iPhone' : 'Android Device';
}

function trustFromProfile(
  profile: Pick<SavedRuntimeProfile, 'trustMode' | 'tlsFingerprintSha256'>,
): DirectTlsTrust {
  if (profile.trustMode === 'pin' && profile.tlsFingerprintSha256) {
    return { trustMode: 'pin', tlsFingerprintSha256: profile.tlsFingerprintSha256 };
  }
  return { trustMode: 'ca' };
}

function credentialKey(profile: Extract<SavedRuntimeProfile, { hostId: string }>) {
  return profile.keyId ? profile.profileId + '.' + profile.keyId : profile.profileId;
}
function forgetCredential(profile: SavedRuntimeProfile) {
  return 'hostId' in profile
    ? deleteHubDeviceIdentity(credentialKey(profile))
    : deleteDeviceToken(profile.profileId);
}
function scopedTransportFor(
  profile: SavedRuntimeProfile,
  credential: string | Identity,
  agentId?: string,
) {
  if ('hostId' in profile) {
    if (typeof credential === 'string' || (profile.keyId ?? profile.deviceId) !== credential.id)
      throw new Error('Invalid E2EE identity');
    return createMobileEncryptedTransport({
      ...(profile.transportKind === 'direct-e2ee'
        ? {
            directUrl: profile.endpoint,
            ...(profile.tlsFingerprintSha256
              ? { tlsFingerprintSha256: profile.tlsFingerprintSha256 }
              : {}),
          }
        : { relayUrl: profile.endpoint }),
      hostId: profile.hostId,
      hostSignPublic: profile.hostSignPublic,
      ...(profile.encryptedRoutes ? { encryptedRoutes: profile.encryptedRoutes } : {}),
      deviceIdentity: credential,
      ...(agentId ? { agentId } : {}),
    });
  }
  if (typeof credential !== 'string') throw new Error('Missing Direct credential');
  return createAuthenticatedTransport({
    baseUrl: profile.endpoint,
    trust: trustFromProfile(profile),
    token: credential,
    ...(agentId ? { agentId } : {}),
  });
}

function classifyError(error: unknown, endpoint?: string): ConnectionFailure {
  if (error instanceof GatewayClientError) {
    if (error.status === 401 || error.code === 'unauthorized' || error.code === 'device_revoked') {
      return { kind: 'auth', message: error.message, ...(endpoint ? { endpoint } : {}) };
    }
    if (
      error.code === 'pairing_expired' ||
      error.code === 'pairing_invalid' ||
      error.status === 400 ||
      error.status === 410
    ) {
      return { kind: 'pairing', message: error.message, ...(endpoint ? { endpoint } : {}) };
    }
    return { kind: 'network', message: error.message, ...(endpoint ? { endpoint } : {}) };
  }
  if (error instanceof DirectTlsError) {
    const lower = error.message.toLowerCase();
    if (
      error.code === 'tls_config_error' ||
      error.code === 'insecure_scheme' ||
      error.code === 'redirect_blocked' ||
      lower.includes('certificate') ||
      lower.includes('ssl') ||
      lower.includes('tls') ||
      lower.includes('fingerprint') ||
      lower.includes('spki') ||
      lower.includes('trust')
    ) {
      return { kind: 'tls', message: error.message, ...(endpoint ? { endpoint } : {}) };
    }
    return { kind: 'network', message: error.message, ...(endpoint ? { endpoint } : {}) };
  }
  if (
    error instanceof Error &&
    ['invalid_or_expired_pair_code', 'invalid_or_expired_invite'].includes(error.message)
  )
    return { kind: 'pairing', message: error.message };
  const message = error instanceof Error ? error.message : 'Unable to reach Runtime';
  return { kind: 'unknown', message, ...(endpoint ? { endpoint } : {}) };
}

export function isAuthError(error: unknown): error is GatewayClientError {
  if (error instanceof GatewayClientError) {
    return (
      error.status === 401 ||
      error.code === 'unauthorized' ||
      error.code === 'device_revoked' ||
      error.code === 'session_expired'
    );
  }
  return false;
}

export function ConnectionProvider({ children }: { children: ReactNode }) {
  const appStateRef = useRef<MobileAppStateStore | null>(null);
  if (!appStateRef.current) {
    appStateRef.current = new MobileAppStateStore();
  }
  const appState = appStateRef.current;

  const [phase, setPhase] = useState<ConnectionPhase>('booting');
  const [profiles, setProfiles] = useState<SavedRuntimeProfile[]>([]);
  const [activeProfile, setActiveProfile] = useState<SavedRuntimeProfile | null>(null);
  const [session, setSession] = useState<ActiveSessionContext | null>(null);
  const [connectingHostLabel, setConnectingHostLabel] = useState<string | null>(null);
  const [failure, setFailure] = useState<ConnectionFailure | null>(null);
  const [isOfflineBrowsing, setIsOfflineBrowsing] = useState(false);
  const [isNetworkOnline, setIsNetworkOnline] = useState(true);
  const [foregroundCount, setForegroundCount] = useState(0);

  const abortRef = useRef<AbortController | null>(null);
  const attemptIdRef = useRef(0);
  const lastAttemptRef = useRef<LastAttempt | null>(null);
  const sessionRef = useRef<ActiveSessionContext | null>(null);
  sessionRef.current = session;
  const activeProfileRef = useRef<SavedRuntimeProfile | null>(null);
  activeProfileRef.current = activeProfile;

  useEffect(
    () => () => {
      session?.transport.close?.();
    },
    [session?.transport],
  );
  const reloadProfiles = useCallback(() => {
    const all = listSavedProfiles();
    setProfiles(all);
    return all;
  }, []);

  const establishAuthenticatedSession = useCallback(
    async (
      profile: SavedRuntimeProfile,
      credential: string | Identity,
      expectedAttempt: number,
      preferredAgentId?: string,
    ): Promise<boolean> => {
      const bootstrapTransport = await scopedTransportFor(profile, credential);
      if (attemptIdRef.current !== expectedAttempt) {
        bootstrapTransport.close?.();
        return false;
      }
      const deviceClient = createDeviceClient(bootstrapTransport);
      const [sessionInfo, meInfo, agentsResponse] = await Promise.all([
        deviceClient.session(),
        bootstrapTransport.gateway.me(),
        bootstrapTransport.gateway.agents(),
      ]).finally(() => bootstrapTransport.close?.());
      if (attemptIdRef.current !== expectedAttempt) return false;

      const verified = 'hostId' in profile ? bindEncryptedProfile(profile, sessionInfo) : profile;
      const agents = agentsResponse.items;
      const chosenAgent =
        agents.find((item) => item.agentId === (preferredAgentId ?? verified.activeAgentId)) ??
        agents[0];
      const resolvedAgentId = chosenAgent?.agentId ?? 'default';

      const updatedProfile: SavedRuntimeProfile = {
        ...verified,
        accountId: sessionInfo.account?.accountId ?? meInfo.accountId,
        accountName:
          sessionInfo.account?.displayName ||
          sessionInfo.account?.username ||
          profile.accountName ||
          'Account',
        accountEmail: sessionInfo.account?.username || profile.accountEmail,
        activeAgentId: resolvedAgentId,
        isActive: true,
        lastConnectedAt: new Date().toISOString(),
      };

      const scopedTransport = await scopedTransportFor(updatedProfile, credential, resolvedAgentId);
      if (attemptIdRef.current !== expectedAttempt) {
        scopedTransport.close?.();
        return false;
      }
      try {
        if ('hostId' in updatedProfile && typeof credential !== 'string' && !('keyId' in profile)) {
          const key = credentialKey(updatedProfile);
          await saveHubDeviceIdentity(key, credential);
          if (attemptIdRef.current !== expectedAttempt) {
            scopedTransport.close?.();
            await deleteHubDeviceIdentity(key);
            return false;
          }
        }
        upsertSavedProfile(updatedProfile);
        lastAttemptRef.current = { type: 'restore', profileId: updatedProfile.profileId };
      } catch (error) {
        scopedTransport.close?.();
        throw error;
      }
      reloadProfiles();
      setActiveProfile(updatedProfile);

      const { epoch } = appState.activateScope(
        toProfileRecord(updatedProfile, resolvedAgentId),
        resolvedAgentId,
      );
      appState.setConnectionStatus(epoch, 'connected');

      setSession({
        profile: updatedProfile,
        ...(typeof credential === 'string' ? { token: credential } : {}),
        agentId: resolvedAgentId,
        agents,
        transport: scopedTransport,
        attempt: expectedAttempt,
        epoch,
      });
      setFailure(null);
      setIsOfflineBrowsing(false);
      setConnectingHostLabel(null);
      setPhase('connected');
      return true;
    },
    [appState, reloadProfiles],
  );

  const handleAuthInvalidated = useCallback(
    async (
      source: { profile: SavedRuntimeProfile; attempt: number; epoch?: number },
      reason?: string,
    ) => {
      if (source.attempt !== attemptIdRef.current) return;
      const { profile } = source;
      // A failed restore has no active epoch yet. Live requests must also own the active scope.
      if (
        !appState.clearAccountSession(profile.runtimeId, profile.accountId, {
          keepProfileForRelogin: true,
          ...(source.epoch !== undefined ? { expectedEpoch: source.epoch } : {}),
        })
      )
        return;

      attemptIdRef.current++;
      abortRef.current?.abort();
      lastAttemptRef.current = null;
      sessionRef.current?.transport.close?.();
      clearAllDirectTlsSessions();
      clearScopedStorageForAccount(profile.runtimeId, profile.accountId);
      setSession(null);
      setIsOfflineBrowsing(false);
      setConnectingHostLabel(null);
      setFailure({
        kind: 'auth',
        message: reason ?? 'Your device authorization is no longer valid.',
        endpoint: profile.endpoint,
      });
      setPhase('expired');
      await forgetCredential(profile);
    },
    [appState],
  );

  const restoreProfile = useCallback(
    async (profile: SavedRuntimeProfile) => {
      const attempt = ++attemptIdRef.current;
      abortRef.current?.abort();
      abortRef.current = new AbortController();
      lastAttemptRef.current = { type: 'restore', profileId: profile.profileId };
      setActiveProfile(profile);
      setConnectingHostLabel(profile.hostName || profile.endpoint);
      setFailure(null);
      setPhase('connecting');

      try {
        const credential =
          'hostId' in profile
            ? await loadHubDeviceIdentity(credentialKey(profile))
            : await loadDeviceToken(profile.profileId);
        if (attemptIdRef.current !== attempt) return;
        if (!credential) {
          setSession(null);
          setConnectingHostLabel(null);
          setPhase('expired');
          return;
        }

        await establishAuthenticatedSession(profile, credential, attempt, profile.activeAgentId);
      } catch (error) {
        if (attemptIdRef.current !== attempt) return;
        if (isAuthError(error)) {
          await handleAuthInvalidated({ profile, attempt }, error.message);
          return;
        }
        setSession(null);
        setConnectingHostLabel(null);
        setFailure(classifyError(error, profile.endpoint));
        setPhase('failed');
      }
    },
    [establishAuthenticatedSession, handleAuthInvalidated],
  );

  useEffect(() => {
    const all = reloadProfiles();
    // Do not clobber a pairing/login flow already initiated during cold-start deep link handling.
    if (attemptIdRef.current > 0) return;
    const active = getActiveSavedProfile() ?? all[0] ?? null;
    if (!active) {
      setPhase('unauthenticated');
      return;
    }
    void restoreProfile(active);
  }, [reloadProfiles, restoreProfile]);

  const pairWithUri = useCallback(
    async (rawUri: string): Promise<boolean> => {
      let ticket: ReturnType<typeof parseMobilePairingUri>;
      try {
        ticket = parseMobilePairingUri(rawUri);
      } catch (error) {
        setFailure({
          kind: 'pairing',
          message: error instanceof Error ? error.message : 'Invalid pairing code',
        });
        setPhase('failed');
        return false;
      }

      if ('transport' in ticket) {
        const attempt = ++attemptIdRef.current;
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        lastAttemptRef.current = { type: 'pair', uri: rawUri };
        setFailure(null);
        setPhase('connecting');
        try {
          const invite = ticket;
          setConnectingHostLabel(invite.hostName);
          const transportKind = invite.transport;
          const deviceName = defaultDeviceName();
          const paired = await pairEncryptedMobileDevice(rawUri, {
            platform: detectDevicePlatform(),
            deviceName,
            signal: controller.signal,
          });
          if (attemptIdRef.current !== attempt) return false;
          const profile: SavedRuntimeProfile = {
            profileId: '',
            runtimeId: '',
            transportKind,
            hostId: invite.hostId,
            hostName: invite.hostName,
            hostSignPublic: invite.hostSignPublic,
            hostDhPublic: invite.hostDhPublic,
            endpoint: paired.baseUrl,
            ...(paired.tlsFingerprintSha256
              ? { tlsFingerprintSha256: paired.tlsFingerprintSha256 }
              : {}),
            deviceId: paired.deviceId,
            deviceName,
            accountId: '',
            accountEmail: '',
            accountName: '',
            isActive: true,
            lastConnectedAt: new Date().toISOString(),
          };
          return await establishAuthenticatedSession(profile, paired.deviceIdentity, attempt);
        } catch (error) {
          if (attemptIdRef.current !== attempt) return false;
          setConnectingHostLabel(null);
          setFailure(classifyError(error));
          setPhase('failed');
          return false;
        }
      }
      const attempt = ++attemptIdRef.current;
      abortRef.current?.abort();
      abortRef.current = new AbortController();
      lastAttemptRef.current = { type: 'pair', uri: rawUri };

      setConnectingHostLabel(ticket.hostName);
      setFailure(null);
      setPhase('connecting');

      const trust: DirectTlsTrust =
        ticket.trustMode === 'pin'
          ? { trustMode: 'pin', tlsFingerprintSha256: ticket.tlsFingerprintSha256 ?? '' }
          : { trustMode: 'ca' };

      let lastError: unknown = new Error('Could not reach any Runtime endpoint');
      let lastEndpoint: string | undefined;

      try {
        const pinnedFetch = createDirectTlsFetch(trust, { timeoutMs: 15_000 });
        let pairedResult: Awaited<ReturnType<typeof pairWithTicket>> | null = null;
        let pairedEndpoint: string | null = null;

        for (const endpoint of ticket.endpoints) {
          if (attemptIdRef.current !== attempt) return false;
          lastEndpoint = endpoint;
          try {
            pairedResult = await pairWithTicket(
              ticket,
              endpoint,
              { deviceName: defaultDeviceName(), platform: detectDevicePlatform() },
              ticket.trustMode === 'pin'
                ? {
                    fetch: pinnedFetch,
                    ...(ticket.tlsFingerprintSha256
                      ? { pinnedFingerprint: ticket.tlsFingerprintSha256 }
                      : {}),
                    timeoutMs: 15_000,
                  }
                : { fetch: pinnedFetch, timeoutMs: 15_000 },
            );
            pairedEndpoint = endpoint;
            break;
          } catch (error) {
            lastError = error;
            // Do not keep trying fallback endpoints on hard security or invalid-code errors
            const classified = classifyError(error, endpoint);
            if (
              classified.kind === 'tls' ||
              classified.kind === 'pairing' ||
              classified.kind === 'auth'
            ) {
              break;
            }
          }
        }

        if (attemptIdRef.current !== attempt) return false;
        if (!pairedResult || !pairedEndpoint) {
          setConnectingHostLabel(null);
          setFailure(classifyError(lastError, lastEndpoint));
          setPhase('failed');
          return false;
        }

        const accountId = pairedResult.account.accountId;
        const pid = profileIdFor(pairedResult.runtimeId, accountId);
        await saveDeviceToken(pid, pairedResult.token);

        const profile: SavedRuntimeProfile = {
          profileId: pid,
          runtimeId: pairedResult.runtimeId,
          hostName: ticket.hostName,
          endpoint: pairedEndpoint,
          trustMode: ticket.trustMode,
          ...(ticket.tlsFingerprintSha256
            ? { tlsFingerprintSha256: ticket.tlsFingerprintSha256 }
            : {}),
          accountId,
          accountName:
            pairedResult.account.displayName || pairedResult.account.username || 'Account',
          accountEmail: pairedResult.account.username,
          deviceId: pairedResult.device.deviceId,
          deviceName: pairedResult.device.deviceName,
          isActive: true,
          lastConnectedAt: new Date().toISOString(),
        };

        return await establishAuthenticatedSession(profile, pairedResult.token, attempt);
      } catch (error) {
        if (attemptIdRef.current !== attempt) return false;
        setConnectingHostLabel(null);
        setFailure(classifyError(error, lastEndpoint));
        setPhase('failed');
        return false;
      }
    },
    [establishAuthenticatedSession],
  );

  const loginManually = useCallback(
    async (input: {
      baseUrl: string;
      username: string;
      password: string;
      existingProfile?: SavedRuntimeProfile | undefined;
    }): Promise<boolean> => {
      if (input.existingProfile && 'hostId' in input.existingProfile) return false;
      const normalizedUrl = input.baseUrl.trim().replace(/\/+$/, '');
      const attempt = ++attemptIdRef.current;
      abortRef.current?.abort();
      abortRef.current = new AbortController();
      lastAttemptRef.current = {
        type: 'manual',
        baseUrl: normalizedUrl,
        username: input.username.trim(),
        password: input.password,
        ...(input.existingProfile ? { existingProfile: input.existingProfile } : {}),
      };

      const existing = input.existingProfile;
      const trust: DirectTlsTrust =
        existing && existing.trustMode === 'pin' && existing.tlsFingerprintSha256
          ? { trustMode: 'pin', tlsFingerprintSha256: existing.tlsFingerprintSha256 }
          : { trustMode: 'ca' };

      let hostLabel = existing?.hostName ?? normalizedUrl;
      try {
        hostLabel = existing?.hostName ?? parseDirectUrl(normalizedUrl).host;
      } catch {
        // Keep raw label
      }

      setConnectingHostLabel(hostLabel);
      setFailure(null);
      setPhase('connecting');

      try {
        const tlsFetch = createDirectTlsFetch(trust, { timeoutMs: 15_000 });
        const loginResult = await loginDevice(
          normalizedUrl,
          {
            username: input.username.trim(),
            password: input.password,
            deviceName: existing?.deviceName ?? defaultDeviceName(),
            platform: detectDevicePlatform(),
            ...(existing?.deviceId ? { deviceId: existing.deviceId } : {}),
          },
          trust.trustMode === 'pin'
            ? {
                trustMode: 'pin',
                tlsFingerprintSha256: trust.tlsFingerprintSha256,
                fetch: tlsFetch,
                ...(existing?.runtimeId ? { expectedRuntimeId: existing.runtimeId } : {}),
                timeoutMs: 15_000,
              }
            : {
                trustMode: 'ca',
                fetch: tlsFetch,
                ...(existing?.runtimeId ? { expectedRuntimeId: existing.runtimeId } : {}),
                timeoutMs: 15_000,
              },
        );

        if (attemptIdRef.current !== attempt) return false;

        const accountId = loginResult.account.accountId;
        const pid = profileIdFor(loginResult.runtimeId, accountId);
        await saveDeviceToken(pid, loginResult.token);

        const profile: SavedRuntimeProfile = {
          profileId: pid,
          runtimeId: loginResult.runtimeId,
          hostName: existing?.hostName ?? hostLabel,
          endpoint: parseDirectUrl(normalizedUrl).origin,
          trustMode: trust.trustMode,
          ...(trust.trustMode === 'pin'
            ? { tlsFingerprintSha256: trust.tlsFingerprintSha256 }
            : {}),
          accountId,
          accountName:
            loginResult.account.displayName ||
            loginResult.account.username ||
            input.username.trim(),
          accountEmail: loginResult.account.username,
          deviceId: loginResult.device.deviceId,
          deviceName: loginResult.device.deviceName,
          ...(existing?.activeAgentId ? { activeAgentId: existing.activeAgentId } : {}),
          isActive: true,
          lastConnectedAt: new Date().toISOString(),
        };

        // Clear raw password from memory immediately after login
        lastAttemptRef.current = { type: 'restore', profileId: pid };
        return await establishAuthenticatedSession(profile, loginResult.token, attempt);
      } catch (error) {
        if (attemptIdRef.current !== attempt) return false;
        setConnectingHostLabel(null);
        setFailure(classifyError(error, normalizedUrl));
        setPhase('failed');
        return false;
      }
    },
    [establishAuthenticatedSession],
  );

  const switchProfile = useCallback(
    async (profileId: string) => {
      const target = listSavedProfiles().find((p) => p.profileId === profileId);
      if (!target) return;
      sessionRef.current?.transport.close?.();
      clearAllDirectTlsSessions();
      setSession(null);
      setActiveSavedProfile(target.profileId);
      reloadProfiles();
      await restoreProfile({ ...target, isActive: true });
    },
    [reloadProfiles, restoreProfile],
  );

  const removeProfile = useCallback(
    async (profileId: string) => {
      const target = listSavedProfiles().find((p) => p.profileId === profileId);
      if (!target) return;
      if (activeProfileRef.current?.profileId === profileId) {
        attemptIdRef.current++;
        abortRef.current?.abort();
        sessionRef.current?.transport.close?.();
      }
      await forgetCredential(target);
      clearScopedStorageForAccount(target.runtimeId, target.accountId);
      appState.clearAccountSession(target.runtimeId, target.accountId, {
        keepProfileForRelogin: false,
      });
      deleteSavedProfile(profileId);
      const remaining = reloadProfiles();
      if (activeProfileRef.current?.profileId === profileId) {
        clearAllDirectTlsSessions();
        setSession(null);
        setActiveProfile(remaining[0] ?? null);
        if (remaining[0]) {
          setActiveSavedProfile(remaining[0].profileId);
          await restoreProfile(remaining[0]);
        } else {
          setPhase('unauthenticated');
        }
      }
    },
    [appState, reloadProfiles, restoreProfile],
  );

  const selectAgent = useCallback(
    async (agentId: string) => {
      const current = sessionRef.current;
      if (!current || current.agentId === agentId) return;
      const attempt = ++attemptIdRef.current;
      let nextTransport: MobileAuthenticatedTransport;
      try {
        const credential =
          'hostId' in current.profile
            ? await loadHubDeviceIdentity(credentialKey(current.profile))
            : current.token;
        if (attempt !== attemptIdRef.current) return;
        if (!credential) {
          await handleAuthInvalidated({ ...current, attempt });
          return;
        }
        nextTransport = await scopedTransportFor(current.profile, credential, agentId);
        if (attempt !== attemptIdRef.current || sessionRef.current?.epoch !== current.epoch) {
          nextTransport.close?.();
          return;
        }
      } catch (error) {
        if (attempt !== attemptIdRef.current) return;
        if (isAuthError(error)) await handleAuthInvalidated({ ...current, attempt }, error.message);
        else {
          setFailure(classifyError(error, current.profile.endpoint));
          setPhase('failed');
        }
        return;
      }
      const nextEpoch = appState.switchAgent(agentId);
      updateProfileActiveAgent(current.profile.profileId, agentId);
      const updatedProfile: SavedRuntimeProfile = {
        ...current.profile,
        activeAgentId: agentId,
      };
      setActiveProfile(updatedProfile);
      reloadProfiles();

      setSession({
        ...current,
        profile: updatedProfile,
        agentId,
        transport: nextTransport,
        attempt,
        epoch: nextEpoch,
      });
    },
    [appState, reloadProfiles, handleAuthInvalidated],
  );

  const refreshAgents = useCallback(async () => {
    const current = sessionRef.current;
    if (!current) return;
    try {
      const result = await current.transport.gateway.agents();
      if (attemptIdRef.current !== current.attempt) return;
      setSession((prev) =>
        prev?.epoch === current.epoch ? { ...prev, agents: result.items } : prev,
      );
    } catch (error) {
      if (isAuthError(error)) await handleAuthInvalidated(current, error.message);
    }
  }, [handleAuthInvalidated]);

  const signOut = useCallback(async () => {
    const current = sessionRef.current;
    const currentProfile = current?.profile ?? activeProfileRef.current;
    attemptIdRef.current++;
    abortRef.current?.abort();
    lastAttemptRef.current = null;
    if (current) {
      try {
        await createDeviceClient(current.transport).logout();
      } catch {
        // Best-effort server logout
      } finally {
        current.transport.close?.();
      }
    }

    clearAllDirectTlsSessions();
    setSession(null);
    setIsOfflineBrowsing(false);

    if (currentProfile) {
      await forgetCredential(currentProfile);
      appState.clearAccountSession(currentProfile.runtimeId, currentProfile.accountId, {
        keepProfileForRelogin: true,
      });
      clearScopedStorageForAccount(currentProfile.runtimeId, currentProfile.accountId);
      setActiveSavedProfile(null);
    }

    reloadProfiles();
    setActiveProfile(null);
    setFailure(null);
    setPhase('unauthenticated');
  }, [appState, reloadProfiles]);

  const retryLastConnection = useCallback(async () => {
    const last = lastAttemptRef.current;
    if (!last) {
      if (activeProfileRef.current) {
        await restoreProfile(activeProfileRef.current);
      } else {
        setPhase('unauthenticated');
      }
      return;
    }
    if (last.type === 'pair' && last.uri) {
      await pairWithUri(last.uri);
      return;
    }
    if (last.type === 'manual' && last.baseUrl && last.username && last.password) {
      await loginManually({
        baseUrl: last.baseUrl,
        username: last.username,
        password: last.password,
        existingProfile: last.existingProfile,
      });
      return;
    }
    if (activeProfileRef.current) {
      await restoreProfile(activeProfileRef.current);
    }
  }, [loginManually, pairWithUri, restoreProfile]);

  const cancelConnecting = useCallback(() => {
    attemptIdRef.current++;
    abortRef.current?.abort();
    setConnectingHostLabel(null);
    setPhase('unauthenticated');
  }, []);

  const enterOfflineMode = useCallback(() => {
    if (!activeProfileRef.current) return;
    const prof = activeProfileRef.current;
    const resolvedAgent = prof.activeAgentId ?? 'default';
    appState.activateScope(toProfileRecord(prof, resolvedAgent), resolvedAgent);
    setIsOfflineBrowsing(true);
  }, [appState]);

  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const offlineRef = useRef(isOfflineBrowsing);
  offlineRef.current = isOfflineBrowsing;
  const failureRef = useRef(failure);
  failureRef.current = failure;
  const networkOnlineRef = useRef(isNetworkOnline);
  networkOnlineRef.current = isNetworkOnline;

  // Monitor network reachability for weak-network banner & silent reconnect
  useEffect(() => {
    let wasOffline = false;
    const unsubscribe = NetInfo.addEventListener((state) => {
      // Use link connectivity rather than public internet reachability so LAN-only Runtimes
      // never show a false offline banner when connected over local Wi-Fi.
      const online = state.isConnected !== false;
      setIsNetworkOnline(online);
      if (online && wasOffline) {
        if (
          offlineRef.current ||
          (phaseRef.current === 'failed' && failureRef.current?.kind === 'network')
        ) {
          void retryLastConnection();
        }
      }
      wasOffline = !online;
    });
    return () => unsubscribe();
  }, [retryLastConnection]);

  // Monitor AppState foreground/background transitions for catch-up sync & lock-screen revocation check
  useEffect(() => {
    let previousState: AppStateStatus = AppState.currentState;
    const sub = AppState.addEventListener('change', (nextState) => {
      const resumed =
        (previousState === 'background' || previousState === 'inactive') && nextState === 'active';
      previousState = nextState;
      if (!resumed) return;

      setForegroundCount((count) => count + 1);
      const currentSession = sessionRef.current;
      if (currentSession) {
        // Lightweight session check catches revocation that occurred while backgrounded or locked
        const deviceClient = createDeviceClient(currentSession.transport);
        void deviceClient.session().catch((err) => {
          if (isAuthError(err)) void handleAuthInvalidated(currentSession, err.message);
        });
      } else if (offlineRef.current && networkOnlineRef.current) {
        void retryLastConnection();
      }
    });
    return () => sub.remove();
  }, [handleAuthInvalidated, retryLastConnection]);

  const value = useMemo<ConnectionContextValue>(
    () => ({
      phase,
      session,
      activeProfile,
      profiles,
      connectingHostLabel,
      failure,
      appState,
      pairWithUri,
      loginManually,
      switchProfile,
      removeProfile,
      selectAgent,
      refreshAgents,
      signOut,
      retryLastConnection,
      cancelConnecting,
      enterOfflineMode,
      handleAuthInvalidated,
      isOfflineBrowsing,
      isNetworkOnline,
      foregroundCount,
    }),
    [
      phase,
      session,
      activeProfile,
      profiles,
      connectingHostLabel,
      failure,
      appState,
      pairWithUri,
      loginManually,
      switchProfile,
      removeProfile,
      selectAgent,
      refreshAgents,
      signOut,
      retryLastConnection,
      cancelConnecting,
      enterOfflineMode,
      handleAuthInvalidated,
      isOfflineBrowsing,
      isNetworkOnline,
      foregroundCount,
    ],
  );

  return <ConnectionContext.Provider value={value}>{children}</ConnectionContext.Provider>;
}

export function useConnection(): ConnectionContextValue {
  const ctx = useContext(ConnectionContext);
  if (!ctx) throw new Error('useConnection must be used within ConnectionProvider');
  return ctx;
}
