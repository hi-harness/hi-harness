import type { RecordTable } from './record-table.js';
import { randomUUID } from 'node:crypto';
import { ApplicationError } from '@hh/contracts';
import type { DatabaseSync } from 'node:sqlite';
import type { AccountStore, StoredAccount, StoredLoginSession } from '@hh/storage';
import { transaction } from '@hh/sqlite-replication';

const columns = `tenant_id AS tenantId, account_id AS accountId, username,
  password_hash AS passwordHash, external_provider AS externalProvider,
  external_subject AS externalSubject, created_at AS createdAt`;
export function createAccountStore(
  database: DatabaseSync,
  occupied: (owner: StoredAccount) => boolean = (owner) => hasLocalData(database, owner),
): AccountStore {
  function insertSession(session: StoredLoginSession, now: string, passwordHash: string | null) {
    database.prepare('DELETE FROM account_sessions WHERE expires_at <= ?').run(now);
    return (
      database
        .prepare(
          `INSERT INTO account_sessions (token_hash, tenant_id, account_id, expires_at)
      SELECT ?, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM accounts WHERE tenant_id = ? AND account_id = ? AND password_hash IS ?
      )`,
        )
        .run(
          session.tokenHash,
          session.tenantId,
          session.accountId,
          session.expiresAt,
          session.tenantId,
          session.accountId,
          passwordHash,
        ).changes === 1
    );
  }
  function currentGuestId(tenantId: string) {
    return (
      (database
        .prepare('SELECT account_id FROM local_guest_spaces WHERE tenant_id=?')
        .get(tenantId)?.['account_id'] as string | undefined) ?? 'local-user'
    );
  }
  return {
    async currentGuestId(tenantId) {
      return currentGuestId(tenantId);
    },
    async claimGuest(account, guest, registration) {
      return transaction(database, () => {
        const conflict = () =>
          new ApplicationError('local_data_conflict', 'Guest or email data changed');
        if (currentGuestId(guest.tenantId) !== guest.accountId) throw conflict();
        const owner = { ...account, tenantId: guest.tenantId, accountId: guest.accountId };
        if (!registration) {
          // An earlier transfer, a concurrent credential change, or any occupied domain prevents reassignment.
          if (
            account.tenantId !== 'local' ||
            account.accountId === 'local-user' ||
            account.accountId.startsWith('guest-') ||
            !database
              .prepare(
                'SELECT 1 FROM accounts WHERE tenant_id=? AND account_id=? AND password_hash=?',
              )
              .get(account.tenantId, account.accountId, account.passwordHash)
          )
            throw conflict();
          if (occupied(account)) throw conflict();
          database
            .prepare('DELETE FROM account_sessions WHERE tenant_id=? AND account_id=?')
            .run(account.tenantId, account.accountId);
          database
            .prepare('DELETE FROM accounts WHERE tenant_id=? AND account_id=?')
            .run(account.tenantId, account.accountId);
          database
            .prepare(
              `INSERT INTO account_profiles(tenant_id,account_id,display_name)
            SELECT ?,?,display_name FROM account_profiles WHERE tenant_id=? AND account_id=?
            ON CONFLICT(tenant_id,account_id) DO UPDATE SET display_name=excluded.display_name`,
            )
            .run(owner.tenantId, owner.accountId, account.tenantId, account.accountId);
        }
        if (
          !database
            .prepare(
              `INSERT INTO accounts(tenant_id,account_id,username,password_hash,created_at)
            VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING`,
            )
            .run(
              owner.tenantId,
              owner.accountId,
              owner.username,
              owner.passwordHash,
              owner.createdAt,
            ).changes
        )
          throw new ApplicationError('conflict', 'Username or guest is already registered');
        database
          .prepare(
            `INSERT INTO local_guest_spaces VALUES(?,?) ON CONFLICT(tenant_id) DO UPDATE SET account_id=excluded.account_id`,
          )
          .run(guest.tenantId, 'guest-' + randomUUID());
        return owner;
      });
    },
    async create(account) {
      return (
        database
          .prepare(
            `INSERT INTO accounts
        (tenant_id, account_id, username, password_hash, created_at, external_provider, external_subject)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          )
          .run(
            account.tenantId,
            account.accountId,
            account.username,
            account.passwordHash,
            account.createdAt,
            account.externalProvider ?? null,
            account.externalSubject ?? null,
          ).changes === 1
      );
    },
    async find(username) {
      return (
        (database
          .prepare(`SELECT ${columns} FROM accounts WHERE username = ?`)
          .get(username) as unknown as StoredAccount) ?? null
      );
    },
    async findExternal(provider, subject) {
      return (
        (database
          .prepare(
            `SELECT ${columns} FROM accounts WHERE external_provider = ? AND external_subject = ?`,
          )
          .get(provider, subject) as unknown as StoredAccount) ?? null
      );
    },
    async get(tenantId, accountId) {
      return (
        (database
          .prepare(`SELECT ${columns} FROM accounts WHERE tenant_id = ? AND account_id = ?`)
          .get(tenantId, accountId) as unknown as StoredAccount) ?? null
      );
    },
    async list() {
      return database
        .prepare(`SELECT ${columns} FROM accounts ORDER BY created_at, account_id`)
        .all() as unknown as StoredAccount[];
    },
    async displayName(tenantId, accountId) {
      const row = database
        .prepare('SELECT display_name FROM account_profiles WHERE tenant_id = ? AND account_id = ?')
        .get(tenantId, accountId);
      return row ? (row['display_name'] as string) : null;
    },
    async avatarDataUrl(tenantId, accountId) {
      const row = database
        .prepare('SELECT data_url FROM account_avatars WHERE tenant_id = ? AND account_id = ?')
        .get(tenantId, accountId);
      return row ? (row['data_url'] as string) : null;
    },
    async setAvatar(tenantId, accountId, dataUrl) {
      database
        .prepare(
          `
        INSERT INTO account_avatars (tenant_id, account_id, data_url) VALUES (?, ?, ?)
        ON CONFLICT (tenant_id, account_id) DO UPDATE SET data_url = excluded.data_url
      `,
        )
        .run(tenantId, accountId, dataUrl);
    },
    async setDisplayName(tenantId, accountId, displayName, expected) {
      if (expected !== undefined) {
        database
          .prepare(
            'UPDATE account_profiles SET display_name = ? WHERE tenant_id = ? AND account_id = ? AND display_name = ?',
          )
          .run(displayName, tenantId, accountId, expected);
        return;
      }
      database
        .prepare(
          `INSERT INTO account_profiles (tenant_id, account_id, display_name) VALUES (?, ?, ?)
        ON CONFLICT (tenant_id, account_id) DO UPDATE SET display_name = excluded.display_name`,
        )
        .run(tenantId, accountId, displayName);
    },
    async createSession(session, now, passwordHash) {
      return transaction(database, () => insertSession(session, now, passwordHash));
    },
    async changePassword({ expectedPasswordHash, passwordHash, session, now }) {
      return transaction(database, () => {
        const updated = database
          .prepare(
            `UPDATE accounts SET password_hash = ?
          WHERE tenant_id = ? AND account_id = ? AND password_hash = ?`,
          )
          .run(passwordHash, session.tenantId, session.accountId, expectedPasswordHash);
        if (updated.changes !== 1) return false;
        database
          .prepare('DELETE FROM account_sessions WHERE tenant_id = ? AND account_id = ?')
          .run(session.tenantId, session.accountId);
        return insertSession(session, now, passwordHash);
      });
    },
    async session(tokenHash, now) {
      return (
        (database
          .prepare(
            `SELECT ${columns} FROM accounts WHERE (tenant_id, account_id) IN
        (SELECT tenant_id, account_id FROM account_sessions WHERE token_hash = ? AND expires_at > ?)`,
          )
          .get(tokenHash, now) as unknown as StoredAccount) ?? null
      );
    },
    async revokeSession(tokenHash) {
      database.prepare('DELETE FROM account_sessions WHERE token_hash = ?').run(tokenHash);
    },
  };
}

// Keep the original guest scope (and its workspace and attachments) intact. Only an
// email account with login metadata and untouched initialization rows may take it over.
export function hasLocalData(
  db: DatabaseSync,
  owner: StoredAccount,
  table: RecordTable = 'records',
): boolean {
  const keys = [owner.tenantId, owner.accountId];
  const records = db
    .prepare(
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
    )
    .get(...keys);
  if (records) return true;
  // Include both business-table ownership conventions, including tables added by later migrations.
  const ownedTables = db
    .prepare(
      `SELECT s.name, group_concat(c.name) AS cols FROM sqlite_schema s,
      pragma_table_info(s.name) c WHERE s.type='table' AND c.name IN ('tenant','account','tenant_id','account_id')
      AND s.name NOT IN ('${table}','accounts','account_profiles','account_sessions','local_guest_spaces','hh_storage_v2_agents')
      GROUP BY s.name`,
    )
    .all();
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
      db
        .prepare(
          `SELECT 1 FROM "${String(name).replaceAll('"', '""')}" WHERE ${pair[0]}=? AND ${pair[1]}=? LIMIT 1`,
        )
        .get(...keys)
    )
      return true;
  }
  return false;
}
