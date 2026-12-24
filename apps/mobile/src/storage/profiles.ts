import {
  bindEncryptedProfile as bindProfile,
  profileIdFor,
  encryptedRoutes,
} from '@hi-harness/secure-transport/client';
import type { AccountSessionView } from '@hi-harness/contracts';
import * as SQLite from 'expo-sqlite';
import type { ProfileSecurity } from '../state/app-state';

export type SavedRuntimeProfile = ProfileSecurity & {
  profileId: string;
  runtimeId: string;
  hostName: string;
  endpoint: string;
  accountId: string;
  accountName: string;
  accountEmail: string;
  deviceId: string;
  deviceName: string;
  activeAgentId?: string;
  isActive: boolean;
  lastConnectedAt: string;
};

interface ProfileRow {
  transport_kind: string;
  host_id: string | null;
  key_id: string | null;
  encrypted_routes: string | null;
  other_logins: string | null;
  host_sign_public: string | null;
  host_dh_public: string | null;
  profile_id: string;
  runtime_id: string;
  host_name: string;
  endpoint: string;
  trust_mode: string;
  tls_fingerprint_sha256: string | null;
  account_id: string;
  account_name: string;
  account_email: string;
  device_id: string;
  device_name: string;
  active_agent_id: string | null;
  is_active: number;
  last_connected_at: string;
}

let dbInstance: SQLite.SQLiteDatabase | null = null;

export function getMobileDatabase(): SQLite.SQLiteDatabase {
  if (!dbInstance) {
    const db = SQLite.openDatabaseSync('hh_mobile_v1.db');
    db.execSync(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS connection_profiles (
        profile_id TEXT PRIMARY KEY NOT NULL,
        runtime_id TEXT NOT NULL,
        host_name TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        trust_mode TEXT NOT NULL,
        tls_fingerprint_sha256 TEXT,
        account_id TEXT NOT NULL,
        account_name TEXT NOT NULL,
        account_email TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        active_agent_id TEXT,
        is_active INTEGER NOT NULL DEFAULT 0,
        last_connected_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS retired_device_identities (
        credential_ref TEXT PRIMARY KEY NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_preferences (
        pref_key TEXT PRIMARY KEY NOT NULL,
        pref_value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scoped_drafts (
        scope_key TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        draft_text TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, conversation_id)
      );
      CREATE TABLE IF NOT EXISTS scoped_snapshots (
        scope_key TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, conversation_id)
      );
    `);
    db.withTransactionSync(() => {
      const columns = new Set(
        db
          .getAllSync<{ name: string }>('PRAGMA table_info(connection_profiles)')
          .map((row) => row.name),
      );
      for (const [name, definition] of Object.entries({
        transport_kind: "TEXT NOT NULL DEFAULT 'direct'",
        host_id: 'TEXT',
        key_id: 'TEXT',
        encrypted_routes: 'TEXT',
        other_logins: 'TEXT',
        host_sign_public: 'TEXT',
        host_dh_public: 'TEXT',
      })) {
        if (!columns.has(name))
          db.execSync(`ALTER TABLE connection_profiles ADD COLUMN ${name} ${definition}`);
      }
    });
    dbInstance = db;
  }
  return dbInstance;
}

function securityFromRow(row: ProfileRow): ProfileSecurity {
  if (row.transport_kind === 'hub' || row.transport_kind === 'direct-e2ee') {
    if (!row.host_id || !row.host_sign_public || !row.host_dh_public)
      throw new Error('Incomplete E2EE profile');
    return {
      transportKind: row.transport_kind,
      ...(row.transport_kind === 'direct-e2ee' && row.tls_fingerprint_sha256
        ? { tlsFingerprintSha256: row.tls_fingerprint_sha256 }
        : {}),
      hostId: row.host_id,
      ...(row.key_id ? { keyId: row.key_id } : {}),
      ...(row.encrypted_routes
        ? { encryptedRoutes: encryptedRoutes(JSON.parse(row.encrypted_routes)) }
        : {}),
      hostSignPublic: row.host_sign_public,
      hostDhPublic: row.host_dh_public,
    };
  }
  return {
    transportKind: 'direct',
    trustMode: row.trust_mode === 'pin' ? 'pin' : 'ca',
    ...(row.tls_fingerprint_sha256 ? { tlsFingerprintSha256: row.tls_fingerprint_sha256 } : {}),
  };
}
function rowToProfile(row: ProfileRow): SavedRuntimeProfile {
  return {
    profileId: row.profile_id,
    runtimeId: row.runtime_id,
    hostName: row.host_name,
    endpoint: row.endpoint,
    ...securityFromRow(row),
    accountId: row.account_id,
    accountName: row.account_name,
    accountEmail: row.account_email,
    deviceId: row.device_id,
    deviceName: row.device_name,
    ...(row.active_agent_id ? { activeAgentId: row.active_agent_id } : {}),
    isActive: row.is_active === 1,
    lastConnectedAt: row.last_connected_at,
  };
}

export { profileIdFor };

// Pairing invitations do not identify an account. Only the authenticated response can select a profile.
export function bindEncryptedProfile(
  profile: Extract<SavedRuntimeProfile, { hostId: string }>,
  session: AccountSessionView,
): SavedRuntimeProfile {
  const existing = listSavedLogins().filter(
    (p) => p.runtimeId === session.runtimeId && p.accountId === session.account.accountId,
  );
  const encrypted = existing.find((p) => 'hostId' in p);
  const verified = bindProfile(profile, session, encrypted);
  return {
    ...profile,
    ...verified,
    ...(existing[0]?.activeAgentId ? { activeAgentId: existing[0].activeAgentId } : {}),
  };
}

// One account row owns the selected method and shared agent. Only explicit logins are
// selectable. A server-advertised encryptedRoute is a fallback on its original grant.
type LoginMethod = ProfileSecurity &
  Pick<
    SavedRuntimeProfile,
    'hostName' | 'endpoint' | 'deviceId' | 'deviceName' | 'lastConnectedAt'
  >;

function methodOf(profile: SavedRuntimeProfile): LoginMethod {
  const {
    profileId,
    runtimeId,
    accountId,
    accountEmail,
    accountName,
    activeAgentId,
    isActive,
    ...method
  } = profile;
  return method;
}

export function loginId(profile: SavedRuntimeProfile): string {
  return JSON.stringify([profile.profileId, profile.transportKind ?? 'direct']);
}

function loginsForRow(row: ProfileRow): SavedRuntimeProfile[] {
  const selected = rowToProfile(row);
  const others: LoginMethod[] = JSON.parse(row.other_logins ?? '[]');
  return [
    selected,
    ...others.map((method) => ({
      ...method,
      profileId: selected.profileId,
      runtimeId: selected.runtimeId,
      accountId: selected.accountId,
      accountEmail: selected.accountEmail,
      accountName: selected.accountName,
      ...(selected.activeAgentId ? { activeAgentId: selected.activeAgentId } : {}),
      isActive: false,
    })),
  ];
}

export function listSavedLogins(): SavedRuntimeProfile[] {
  return getMobileDatabase()
    .getAllSync<ProfileRow>(
      'SELECT * FROM connection_profiles ORDER BY is_active DESC, last_connected_at DESC',
    )
    .flatMap(loginsForRow);
}

export function listSavedProfiles(): SavedRuntimeProfile[] {
  const db = getMobileDatabase();
  const rows = db.getAllSync<ProfileRow>(
    'SELECT * FROM connection_profiles ORDER BY is_active DESC, last_connected_at DESC',
  );
  return rows.map(rowToProfile);
}

export function getActiveSavedProfile(): SavedRuntimeProfile | null {
  const db = getMobileDatabase();
  const row = db.getFirstSync<ProfileRow>(
    'SELECT * FROM connection_profiles WHERE is_active = 1 LIMIT 1',
  );
  return row ? rowToProfile(row) : null;
}

export function upsertSavedProfile(profile: SavedRuntimeProfile, retiredIdentity?: string): void {
  const db = getMobileDatabase();
  const saved = listSavedLogins().filter((p) => p.profileId === profile.profileId);
  if (saved.some((p) => p.runtimeId !== profile.runtimeId || p.accountId !== profile.accountId)) {
    throw new Error('Runtime account mismatch');
  }
  const others = saved.filter((p) => loginId(p) !== loginId(profile)).map(methodOf);
  db.withTransactionSync(() => {
    writeProfile(profile, others);
    // Only a SecureStore reference, never a private key. A crash after the
    // profile switch must leave enough information to finish cleanup.
    if (retiredIdentity) {
      db.runSync('INSERT OR IGNORE INTO retired_device_identities (credential_ref) VALUES (?)', [
        retiredIdentity,
      ]);
    }
  });
}

function writeProfile(profile: SavedRuntimeProfile, others: LoginMethod[]): void {
  const db = getMobileDatabase();
  if (profile.isActive) {
    db.runSync('UPDATE connection_profiles SET is_active = 0');
  }
  db.runSync(
    `INSERT INTO connection_profiles (
        profile_id, runtime_id, host_name, endpoint, trust_mode, tls_fingerprint_sha256,
        account_id, account_name, account_email, device_id, device_name, active_agent_id,
        is_active, last_connected_at, transport_kind, host_id, host_sign_public, host_dh_public, key_id, encrypted_routes, other_logins
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(profile_id) DO UPDATE SET
        transport_kind = excluded.transport_kind,
        host_id = excluded.host_id,
        key_id=excluded.key_id,
        encrypted_routes=excluded.encrypted_routes,
        other_logins=excluded.other_logins,
        host_sign_public = excluded.host_sign_public,
        host_dh_public = excluded.host_dh_public,
        host_name = excluded.host_name,
        endpoint = excluded.endpoint,
        trust_mode = excluded.trust_mode,
        tls_fingerprint_sha256 = excluded.tls_fingerprint_sha256,
        account_name = excluded.account_name,
        account_email = excluded.account_email,
        device_id = excluded.device_id,
        device_name = excluded.device_name,
        active_agent_id = COALESCE(excluded.active_agent_id, connection_profiles.active_agent_id),
        is_active = excluded.is_active,
        last_connected_at = excluded.last_connected_at`,
    [
      profile.profileId,
      profile.runtimeId,
      profile.hostName,
      profile.endpoint,
      profile.trustMode ?? profile.transportKind,
      profile.tlsFingerprintSha256 ?? null,
      profile.accountId,
      profile.accountName,
      profile.accountEmail,
      profile.deviceId,
      profile.deviceName,
      profile.activeAgentId ?? null,
      profile.isActive ? 1 : 0,
      profile.lastConnectedAt,
      profile.transportKind ?? 'direct',
      'hostId' in profile ? profile.hostId : null,
      'hostId' in profile ? profile.hostSignPublic : null,
      'hostId' in profile ? profile.hostDhPublic : null,
      'hostId' in profile ? (profile.keyId ?? null) : null,
      'hostId' in profile && profile.encryptedRoutes
        ? JSON.stringify(profile.encryptedRoutes)
        : null,
      JSON.stringify(others),
    ],
  );
}

export function setActiveSavedProfile(profileId: string | null): void {
  const db = getMobileDatabase();
  db.withTransactionSync(() => {
    db.runSync('UPDATE connection_profiles SET is_active = 0');
    if (profileId) {
      db.runSync('UPDATE connection_profiles SET is_active = 1 WHERE profile_id = ?', [profileId]);
    }
  });
}

export function updateProfileActiveAgent(profileId: string, agentId: string): void {
  const db = getMobileDatabase();
  db.runSync('UPDATE connection_profiles SET active_agent_id = ? WHERE profile_id = ?', [
    agentId,
    profileId,
  ]);
}

export function deleteSavedLogin(target: SavedRuntimeProfile): void {
  const db = getMobileDatabase();
  const remaining = listSavedLogins().filter(
    (p) => p.profileId === target.profileId && loginId(p) !== loginId(target),
  );
  const [next, ...others] = remaining;
  if (!next) {
    deleteSavedProfile(target.profileId);
    return;
  }
  db.withTransactionSync(() => {
    writeProfile(next, others.map(methodOf));
  });
}

export function deleteSavedProfile(profileId: string): void {
  const db = getMobileDatabase();
  db.runSync('DELETE FROM connection_profiles WHERE profile_id = ?', [profileId]);
}

export function readPreference(key: string): string | null {
  try {
    const db = getMobileDatabase();
    const row = db.getFirstSync<{ pref_value: string }>(
      'SELECT pref_value FROM app_preferences WHERE pref_key = ?',
      [key],
    );
    return row?.pref_value ?? null;
  } catch {
    return null;
  }
}

export function writePreference(key: string, value: string): void {
  try {
    const db = getMobileDatabase();
    db.runSync(
      'INSERT INTO app_preferences (pref_key, pref_value) VALUES (?, ?) ON CONFLICT(pref_key) DO UPDATE SET pref_value = excluded.pref_value',
      [key, value],
    );
  } catch {
    // Non-fatal preference write
  }
}

export function deletePreference(key: string): void {
  try {
    const db = getMobileDatabase();
    db.runSync('DELETE FROM app_preferences WHERE pref_key = ?', [key]);
  } catch {
    // Non-fatal preference cleanup
  }
}

export function clearScopedStorageForAccount(runtimeId: string, accountId: string): void {
  try {
    const db = getMobileDatabase();
    const prefix = `${runtimeId}::${accountId}::`;
    db.runSync('DELETE FROM scoped_drafts WHERE instr(scope_key, ?) = 1', [prefix]);
    db.runSync('DELETE FROM scoped_snapshots WHERE instr(scope_key, ?) = 1', [prefix]);
  } catch {
    // Best-effort cleanup
  }
}
