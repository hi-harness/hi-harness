import { prepareCached } from '../stmt-cache.js';
import type { DatabaseSync } from 'node:sqlite';
import type { DeviceGrantSource, DevicePlatform } from '@hi-harness/contracts';
import type {
  AccountBackendReader,
  StoredAccount,
  StoredDeviceGrant,
  StoredSessionLookup,
} from '@hi-harness/storage';
import { assertSqlIdentifier } from '../schema.js';

const ACCOUNT_COLUMNS = `tenant_id AS tenantId, account_id AS accountId, username,
  password_hash AS passwordHash, external_provider AS externalProvider,
  external_subject AS externalSubject, created_at AS createdAt`;

/**
 * Checks whether a single SQLite database contains non-initial user/business data
 * owned by `(tenantId, accountId)`. Works on both unified v1 DBs and individual v2 files.
 */
export function hasLocalDataInDatabase(
  db: DatabaseSync,
  tenantId: string,
  accountId: string,
  recordTable = 'records',
): boolean {
  const table = assertSqlIdentifier(recordTable, 'record table');
  const keys = [tenantId, accountId];

  const hasRecordsTable = prepareCached(
    db,
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
  ).get(table);

  if (hasRecordsTable) {
    const records = prepareCached(
      db,
      `SELECT 1 FROM ${table} r WHERE tenant=? AND account=? AND (
      (agent='' AND collection='agent_directory_v1' AND id='directory' AND revision=1)
      OR (agent='' AND collection='background-budget' AND id='account' AND revision=1)
      OR (agent='default' AND (
        (collection='conversation-views' AND revision=1 AND json_extract(value,'$.title')='主聊'
          AND json_extract(value,'$.purpose') IS NULL)
        OR (collection='conversation-changes' AND json_extract(value,'$.type')='conversation.created'
          AND id='0000000000000001')
        OR (collection='conversation-control' AND ((id='main' AND json_extract(value,'$.cursor')<=1) OR (id='native-run-bodies' AND revision=1)))
        OR (collection='event_storage' AND id IN ('window-v1','inbox-v1') AND value='{"version":1}')
        OR (collection='memory-processing' AND id='current' AND NOT EXISTS
          (SELECT 1 FROM json_each(r.value,'$.conversations') WHERE json_extract(json_each.value,'$.lastSeq')>0))
        OR collection='default-schedules'
        OR (collection='schedules' AND revision=1 AND EXISTS
          (SELECT 1 FROM ${table} d WHERE d.tenant=r.tenant AND d.account=r.account AND d.agent=r.agent
            AND d.collection='default-schedules' AND json_extract(d.value,'$.scheduleId')=r.id))
      ))
    ) IS NOT TRUE LIMIT 1`,
    ).get(...keys);
    if (records) return true;
  }

  const ownedTables = prepareCached(
    db,
    `SELECT s.name, group_concat(c.name) AS cols FROM sqlite_schema s,
      pragma_table_info(s.name) c WHERE s.type='table' AND c.name IN ('tenant','account','tenant_id','account_id')
      AND s.name NOT IN (?,'accounts','account_profiles','account_sessions','device_grants','local_guest_spaces','output_index','output_index_scopes')
      GROUP BY s.name`,
  ).all(table);

  for (const { name, cols } of ownedTables) {
    const columns = String(cols).split(',');
    const pair =
      columns.includes('tenant') && columns.includes('account')
        ? ['tenant', 'account']
        : columns.includes('tenant_id') && columns.includes('account_id')
          ? ['tenant_id', 'account_id']
          : undefined;
    if (
      pair &&
      prepareCached(
        db,
        `SELECT 1 FROM "${String(name).replaceAll('"', '""')}" WHERE ${pair[0]}=? AND ${pair[1]}=? LIMIT 1`,
      ).get(...keys)
    ) {
      return true;
    }
  }

  return false;
}

export interface SqliteAccountsReaderOptions {
  readonly recordTable?: string;
  /**
   * Optional provider returning additional per-PA databases (main/events/memory)
   * for `(tenantId, accountId)` so `hasLocalData` checks across all `1+3N` files in SQLite v2.
   */
  readonly listAccountDatabases?: (
    tenantId: string,
    accountId: string,
  ) => readonly DatabaseSync[] | Promise<readonly DatabaseSync[]>;
}

function toStoredAccount(row: Record<string, unknown> | undefined): StoredAccount | null {
  if (!row) return null;
  return {
    tenantId: String(row['tenantId']),
    accountId: String(row['accountId']),
    username: String(row['username']),
    passwordHash: row['passwordHash'] === null ? null : String(row['passwordHash']),
    externalProvider: row['externalProvider'] === null ? null : String(row['externalProvider']),
    externalSubject: row['externalSubject'] === null ? null : String(row['externalSubject']),
    createdAt: String(row['createdAt']),
  };
}

function toStoredDeviceGrant(row: Record<string, unknown> | undefined): StoredDeviceGrant | null {
  if (!row || row['deviceId'] === null || row['deviceId'] === undefined) return null;
  return {
    deviceId: String(row['deviceId']),
    tenantId: String(row['tenantId']),
    accountId: String(row['accountId']),
    platform: String(row['platform']) as DevicePlatform,
    deviceName: String(row['deviceName']),
    grantSource: String(row['grantSource']) as DeviceGrantSource,
    createdAt: String(row['createdAt']),
    lastSeenAt: String(row['lastSeenAt']),
    revokedAt: row['revokedAt'] === null ? null : String(row['revokedAt']),
  };
}

const DEVICE_GRANT_COLUMNS = `device_id AS deviceId, tenant_id AS tenantId, account_id AS accountId,
  platform, device_name AS deviceName, grant_source AS grantSource,
  created_at AS createdAt, last_seen_at AS lastSeenAt, revoked_at AS revokedAt`;

/**
 * Shared SQLite `AccountBackendReader` parameterized by `DatabaseSync` (`shared.sqlite` or unified v1 DB).
 */
export function createSqliteAccountsReader(
  dbOrGetter: DatabaseSync | (() => DatabaseSync),
  options: SqliteAccountsReaderOptions = {},
): AccountBackendReader {
  const table = assertSqlIdentifier(options.recordTable ?? 'records', 'record table');
  const getDb = typeof dbOrGetter === 'function' ? dbOrGetter : () => dbOrGetter;

  return {
    async currentGuestId(tenantId: string): Promise<string> {
      const row = prepareCached(
        getDb(),
        'SELECT account_id FROM local_guest_spaces WHERE tenant_id=?',
      ).get(tenantId);
      return row ? String(row['account_id']) : 'local-user';
    },

    async find(username: string): Promise<StoredAccount | null> {
      const row = prepareCached(
        getDb(),
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE username = ?`,
      ).get(username);
      return toStoredAccount(row);
    },

    async findExternal(provider: string, subject: string): Promise<StoredAccount | null> {
      const row = prepareCached(
        getDb(),
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE external_provider = ? AND external_subject = ?`,
      ).get(provider, subject);
      return toStoredAccount(row);
    },

    async get(tenantId: string, accountId: string): Promise<StoredAccount | null> {
      const row = prepareCached(
        getDb(),
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE tenant_id = ? AND account_id = ?`,
      ).get(tenantId, accountId);
      return toStoredAccount(row);
    },

    async list(): Promise<StoredAccount[]> {
      return prepareCached(
        getDb(),
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts ORDER BY created_at, account_id`,
      )
        .all()
        .map((row) => toStoredAccount(row)!);
    },

    async displayName(tenantId: string, accountId: string): Promise<string | null> {
      const row = prepareCached(
        getDb(),
        'SELECT display_name FROM account_profiles WHERE tenant_id = ? AND account_id = ?',
      ).get(tenantId, accountId);
      return row ? String(row['display_name']) : null;
    },

    async avatarDataUrl(tenantId: string, accountId: string): Promise<string | null> {
      const row = prepareCached(
        getDb(),
        'SELECT data_url FROM account_avatars WHERE tenant_id = ? AND account_id = ?',
      ).get(tenantId, accountId);
      return row ? String(row['data_url']) : null;
    },

    async session(tokenHash: string, now: string): Promise<StoredAccount | null> {
      const lookup = await this.sessionWithDevice(tokenHash, now);
      return lookup?.account ?? null;
    },

    async sessionWithDevice(tokenHash: string, now: string): Promise<StoredSessionLookup | null> {
      const row = prepareCached(
        getDb(),
        `SELECT a.tenant_id AS tenantId, a.account_id AS accountId, a.username,
          a.password_hash AS passwordHash, a.external_provider AS externalProvider,
          a.external_subject AS externalSubject, a.created_at AS createdAt,
          s.device_id AS sessionDeviceId,
          d.device_id AS grantDeviceId, d.platform AS grantPlatform,
          d.device_name AS grantDeviceName, d.grant_source AS grantSource,
          d.created_at AS grantCreatedAt, d.last_seen_at AS grantLastSeenAt,
          d.revoked_at AS grantRevokedAt
        FROM account_sessions s
        JOIN accounts a ON a.tenant_id = s.tenant_id AND a.account_id = s.account_id
        LEFT JOIN device_grants d
          ON d.device_id = s.device_id
          AND d.tenant_id = s.tenant_id
          AND d.account_id = s.account_id
        WHERE s.token_hash = ? AND s.expires_at > ?`,
      ).get(tokenHash, now);
      if (!row) return null;
      const account = toStoredAccount(row);
      if (!account) return null;
      const sessionDeviceId =
        row['sessionDeviceId'] === null || row['sessionDeviceId'] === undefined
          ? null
          : String(row['sessionDeviceId']);
      if (sessionDeviceId === null) {
        return { account, device: null };
      }
      if (
        row['grantDeviceId'] === null ||
        row['grantDeviceId'] === undefined ||
        row['grantRevokedAt'] !== null
      ) {
        return null;
      }
      const device: StoredDeviceGrant = {
        deviceId: String(row['grantDeviceId']),
        tenantId: account.tenantId,
        accountId: account.accountId,
        platform: String(row['grantPlatform']) as DevicePlatform,
        deviceName: String(row['grantDeviceName']),
        grantSource: String(row['grantSource']) as DeviceGrantSource,
        createdAt: String(row['grantCreatedAt']),
        lastSeenAt: String(row['grantLastSeenAt']),
        revokedAt: null,
      };
      return { account, device };
    },

    async listDeviceGrants(tenantId: string, accountId: string): Promise<StoredDeviceGrant[]> {
      return prepareCached(
        getDb(),
        `SELECT ${DEVICE_GRANT_COLUMNS} FROM device_grants
         WHERE tenant_id = ? AND account_id = ? AND revoked_at IS NULL
         ORDER BY last_seen_at DESC, created_at DESC, device_id ASC`,
      )
        .all(tenantId, accountId)
        .map((row) => toStoredDeviceGrant(row)!);
    },

    async getDeviceGrant(
      tenantId: string,
      accountId: string,
      deviceId: string,
    ): Promise<StoredDeviceGrant | null> {
      const row = prepareCached(
        getDb(),
        `SELECT ${DEVICE_GRANT_COLUMNS} FROM device_grants
         WHERE tenant_id = ? AND account_id = ? AND device_id = ?`,
      ).get(tenantId, accountId, deviceId);
      return toStoredDeviceGrant(row);
    },

    async hasLocalData(tenantId: string, accountId: string): Promise<boolean> {
      if (hasLocalDataInDatabase(getDb(), tenantId, accountId, table)) {
        return true;
      }
      if (options.listAccountDatabases) {
        const extraDbs = await options.listAccountDatabases(tenantId, accountId);
        for (const extraDb of extraDbs) {
          if (hasLocalDataInDatabase(extraDb, tenantId, accountId, table)) {
            return true;
          }
        }
      }
      return false;
    },
  };
}
