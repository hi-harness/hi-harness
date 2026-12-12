/**
 * Lean 3-layer App State for @hi-harness/mobile:
 * 1. Connection scope (runtime, account, agent, monotonic epoch for stale-response isolation)
 * 2. Business state (active conversation projection, run/approval state)
 * 3. Local state (drafts, read-only cache, manually retryable failed sends with stable clientMessageId)
 *
 * All local cache and draft keys are strictly scoped by runtimeId + accountId + agentId,
 * and completely wiped on sign-out or device revocation.
 */

import type { MessageQuoteInput, MessageReference, EncryptedRoute } from '@hi-harness/contracts';

export interface RuntimeScope {
  readonly runtimeId: string;
  readonly accountId: string;
  readonly agentId: string;
}

export type ProfileSecurity =
  | {
      readonly transportKind?: 'direct';
      readonly trustMode: 'pin' | 'ca';
      readonly tlsFingerprintSha256?: string;
    }
  | {
      readonly transportKind: 'hub' | 'direct-e2ee';
      readonly hostId: string;
      readonly keyId?: string;
      readonly encryptedRoutes?: readonly EncryptedRoute[];
      readonly hostSignPublic: string;
      readonly hostDhPublic: string;
      readonly trustMode?: never;
      readonly tlsFingerprintSha256?: string;
    };
export type ConnectionProfileRecord = ProfileSecurity & {
  readonly profileId: string;
  readonly runtimeId: string;
  readonly hostName: string;
  readonly endpoint: string;
  readonly accountId: string;
  readonly accountEmail: string;
  readonly deviceId?: string;
  readonly lastAgentId: string;
};

export interface FailedSendItem {
  readonly clientMessageId: string;
  readonly conversationId: string;
  readonly text: string;
  readonly quote?: MessageQuoteInput | undefined;
  readonly quoteText?: string | undefined;
  readonly references?: readonly MessageReference[] | undefined;
  readonly attachmentIds?: readonly string[] | undefined;
  readonly failedAt: string;
  readonly errorMessage: string;
}

export interface CachedConversation {
  readonly conversationId: string;
  readonly updatedAt: string;
  readonly title: string;
  readonly messageCount: number;
}

export interface MobileAppStateSnapshot {
  readonly epoch: number;
  readonly activeScope: RuntimeScope | null;
  readonly connectionStatus: 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
  readonly profiles: readonly ConnectionProfileRecord[];
  readonly activeProfileId: string | null;
  readonly drafts: Readonly<Record<string, string>>;
  readonly cachedConversations: Readonly<Record<string, CachedConversation>>;
  readonly failedSends: Readonly<Record<string, readonly FailedSendItem[]>>;
}

export function scopePrefix(scope: RuntimeScope): string {
  return `${encodeURIComponent(scope.runtimeId)}::${encodeURIComponent(scope.accountId)}::${encodeURIComponent(scope.agentId)}`;
}

export function conversationScopeKey(scope: RuntimeScope, conversationId: string): string {
  return `${scopePrefix(scope)}::${encodeURIComponent(conversationId)}`;
}

export class MobileAppStateStore {
  private state: MobileAppStateSnapshot = {
    epoch: 0,
    activeScope: null,
    connectionStatus: 'disconnected',
    profiles: [],
    activeProfileId: null,
    drafts: {},
    cachedConversations: {},
    failedSends: {},
  };

  private readonly listeners = new Set<() => void>();

  getSnapshot(): MobileAppStateSnapshot {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(next: MobileAppStateSnapshot): void {
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  /** Activate a runtime/account/agent scope and bump epoch to reject stale in-flight responses. */
  activateScope(
    profile: ConnectionProfileRecord,
    agentId = profile.lastAgentId,
  ): { readonly epoch: number; readonly scope: RuntimeScope } {
    const existing = this.state.profiles.filter((item) => item.profileId !== profile.profileId);
    const updatedProfile: ConnectionProfileRecord = { ...profile, lastAgentId: agentId };
    const scope: RuntimeScope = {
      runtimeId: profile.runtimeId,
      accountId: profile.accountId,
      agentId,
    };
    const epoch = this.state.epoch + 1;
    this.emit({
      ...this.state,
      epoch,
      activeScope: scope,
      activeProfileId: profile.profileId,
      connectionStatus: 'connecting',
      profiles: [updatedProfile, ...existing],
    });
    return { epoch, scope };
  }

  switchAgent(agentId: string): number {
    const current = this.state.activeScope;
    if (!current || current.agentId === agentId) return this.state.epoch;
    const epoch = this.state.epoch + 1;
    const profiles = this.state.profiles.map((profile) =>
      profile.profileId === this.state.activeProfileId
        ? { ...profile, lastAgentId: agentId }
        : profile,
    );
    this.emit({
      ...this.state,
      epoch,
      activeScope: { ...current, agentId },
      profiles,
    });
    return epoch;
  }

  isEpochCurrent(epoch: number): boolean {
    return this.state.epoch === epoch;
  }

  setConnectionStatus(epoch: number, status: MobileAppStateSnapshot['connectionStatus']): boolean {
    if (!this.isEpochCurrent(epoch)) return false;
    this.emit({ ...this.state, connectionStatus: status });
    return true;
  }

  setDraft(conversationId: string, text: string): void {
    const scope = this.state.activeScope;
    if (!scope) return;
    const key = conversationScopeKey(scope, conversationId);
    const drafts = { ...this.state.drafts };
    if (text.length === 0) delete drafts[key];
    else drafts[key] = text;
    this.emit({ ...this.state, drafts });
  }

  getDraft(conversationId: string): string {
    const scope = this.state.activeScope;
    if (!scope) return '';
    return this.state.drafts[conversationScopeKey(scope, conversationId)] ?? '';
  }

  saveCachedConversation(epoch: number, entry: CachedConversation): boolean {
    const scope = this.state.activeScope;
    if (!scope || !this.isEpochCurrent(epoch)) return false;
    const key = conversationScopeKey(scope, entry.conversationId);
    this.emit({
      ...this.state,
      cachedConversations: {
        ...this.state.cachedConversations,
        [key]: entry,
      },
    });
    return true;
  }

  getCachedConversation(conversationId: string): CachedConversation | undefined {
    const scope = this.state.activeScope;
    if (!scope) return undefined;
    return this.state.cachedConversations[conversationScopeKey(scope, conversationId)];
  }

  /** Record a failed send while keeping its original clientMessageId for idempotent manual retry. */
  recordFailedSend(epoch: number, item: FailedSendItem): boolean {
    const scope = this.state.activeScope;
    if (!scope || !this.isEpochCurrent(epoch)) return false;
    const key = conversationScopeKey(scope, item.conversationId);
    const current = this.state.failedSends[key] ?? [];
    const deduped = current.filter((entry) => entry.clientMessageId !== item.clientMessageId);
    this.emit({
      ...this.state,
      failedSends: {
        ...this.state.failedSends,
        [key]: [...deduped, item],
      },
    });
    return true;
  }

  consumeRetryItem(conversationId: string, clientMessageId: string): FailedSendItem | undefined {
    const scope = this.state.activeScope;
    if (!scope) return undefined;
    const key = conversationScopeKey(scope, conversationId);
    const current = this.state.failedSends[key] ?? [];
    const match = current.find((entry) => entry.clientMessageId === clientMessageId);
    if (!match) return undefined;
    const nextList = current.filter((entry) => entry.clientMessageId !== clientMessageId);
    const failedSends = { ...this.state.failedSends };
    if (nextList.length === 0) delete failedSends[key];
    else failedSends[key] = nextList;
    this.emit({ ...this.state, failedSends });
    return match;
  }

  getFailedSends(conversationId: string): readonly FailedSendItem[] {
    const scope = this.state.activeScope;
    if (!scope) return [];
    return this.state.failedSends[conversationScopeKey(scope, conversationId)] ?? [];
  }

  /**
   * Clear active session, drafts, cached snapshots, and failed sends for a runtime + account
   * on sign-out or device revocation. Optionally retain the saved profile metadata for quick re-login.
   */
  clearAccountSession(
    runtimeId: string,
    accountId: string,
    options: { readonly keepProfileForRelogin?: boolean; readonly expectedEpoch?: number } = {},
  ): boolean {
    const activeRemoved =
      this.state.activeScope?.runtimeId === runtimeId &&
      this.state.activeScope?.accountId === accountId;
    if (
      options.expectedEpoch !== undefined &&
      (!activeRemoved || !this.isEpochCurrent(options.expectedEpoch))
    )
      return false;
    const prefix = `${encodeURIComponent(runtimeId)}::${encodeURIComponent(accountId)}::`;
    const drafts: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.state.drafts)) {
      if (!key.startsWith(prefix)) drafts[key] = value;
    }
    const cachedConversations: Record<string, CachedConversation> = {};
    for (const [key, value] of Object.entries(this.state.cachedConversations)) {
      if (!key.startsWith(prefix)) cachedConversations[key] = value;
    }
    const failedSends: Record<string, readonly FailedSendItem[]> = {};
    for (const [key, value] of Object.entries(this.state.failedSends)) {
      if (!key.startsWith(prefix)) failedSends[key] = value;
    }
    const profiles = options.keepProfileForRelogin
      ? this.state.profiles
      : this.state.profiles.filter(
          (item) => !(item.runtimeId === runtimeId && item.accountId === accountId),
        );
    this.emit({
      epoch: activeRemoved ? this.state.epoch + 1 : this.state.epoch,
      activeScope: activeRemoved ? null : this.state.activeScope,
      activeProfileId: activeRemoved ? null : this.state.activeProfileId,
      connectionStatus: activeRemoved ? 'disconnected' : this.state.connectionStatus,
      profiles,
      drafts,
      cachedConversations,
      failedSends,
    });
    return true;
  }
}

/**
 * Tracks the live session epoch and per-conversation request sequence so delayed
 * async responses or WebSocket callbacks from an older scope or target cannot
 * overwrite newer state (B5).
 */
export class AsyncScopeGuard {
  private epoch: number | null = null;
  private targetSeq = 0;

  setEpoch(nextEpoch: number | null): void {
    if (this.epoch !== nextEpoch) {
      this.epoch = nextEpoch;
      this.targetSeq += 1;
    }
  }

  currentEpoch(): number | null {
    return this.epoch;
  }

  beginTargetRequest(): number {
    this.targetSeq += 1;
    return this.targetSeq;
  }

  currentTargetRequest(): number {
    return this.targetSeq;
  }

  isEpochActive(expectedEpoch: number): boolean {
    return this.epoch === expectedEpoch;
  }

  isTargetRequestCurrent(expectedEpoch: number, expectedSeq: number): boolean {
    return this.epoch === expectedEpoch && this.targetSeq === expectedSeq;
  }
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Bytes(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Pure SHA-256 hex digest used to deduplicate initial pairing deep links without
 * ever persisting raw `hhpair://` strings or pairing secrets in SQLite (B11).
 */
export function hashPairUrl(rawUrl: string): string {
  const data = utf8Bytes(rawUrl);
  const bitLen = data.length * 8;
  const paddedLen = ((data.length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}
