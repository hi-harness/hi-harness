import { localGuestMigration } from './migrations/0035-local-guest.js';
import { followupDraftsMigration } from './migrations/0034-followup-drafts.js';
import { accountAvatarsMigration } from './migrations/0032-account-avatars.js';
import { eventQueuesMigration } from './migrations/0031-event-queues.js';
import { modelUsageSourceMigration } from './migrations/0030-model-usage-source.js';
import type { DatabaseSync } from 'node:sqlite';
import type { SqliteStorageHandle } from '@hh/storage';
import { initialMigration } from './migrations/0001-initial.js';
import { goalsMigration } from './migrations/0002-goals.js';

import { eventsMigration } from './migrations/0003-events.js';
import { agentScopeMigration } from './migrations/0004-agent-scope.js';
import { accountsMigration } from './migrations/0005-accounts.js';
import { accountProfilesMigration } from './migrations/0006-account-profiles.js';
import { externalAccountsMigration } from './migrations/0007-external-accounts.js';
import { eventTimeIndexMigration } from './migrations/0008-event-time-index.js';
import { progressMigration } from './migrations/0009-progress.js';
import { goalUpdatesMigration } from './migrations/0010-goal-updates.js';
import { taskWorkerMigration } from './migrations/0011-task-worker.js';
import { progressPublishedMigration } from './migrations/0012-progress-published.js';
import { progressReportsMigration } from './migrations/0013-progress-reports.js';
import { eventSourceTimeIndexMigration } from './migrations/0014-event-source-time-index.js';
import { taskDueMigration } from './migrations/0015-task-due.js';
import { memoryMigration } from './migrations/0016-memory.js';
import { memoryTypeMigration } from './migrations/0017-memory-type.js';
import { memoryLinksMigration } from './migrations/0018-memory-links.js';
import { recentMemoryMigration } from './migrations/0019-recent-memory.js';
import { recentJsonlMigration } from './migrations/0020-recent-jsonl.js';
import { memoryGraphSettingsMigration } from './migrations/0021-memory-graph-settings.js';
import { schedulerTimingMigration } from './migrations/0025-scheduler-timing.js';
import type { SqliteStorageOptions } from '@hh/storage';

import { modelUsageMigration } from './migrations/0022-model-usage.js';
import { taskConfirmationMigration } from './migrations/0023-task-confirmation.js';
import { taskLifecycleMigration } from './migrations/0024-task-lifecycle.js';

import { wikiBrowseMigration } from './migrations/0026-wiki-browse.js';

import { conversationRowsMigration } from './migrations/0027-conversation-rows.js';

import { diagnosticTimeMigration } from '../../../../dist/sqlite/migrations/0028-diagnostic-time.js';
import { outputIndexMigration } from '../../../../dist/sqlite/migrations/0029-output-index.js';
import { promptObservationMigration } from './migrations/0033-prompt-observation.js';

const migrations = [
  initialMigration,
  goalsMigration,
  eventsMigration,
  agentScopeMigration,
  accountsMigration,
  accountProfilesMigration,
  externalAccountsMigration,
  eventTimeIndexMigration,
  progressMigration,
  goalUpdatesMigration,
  taskWorkerMigration,
  progressPublishedMigration,
  progressReportsMigration,
  eventSourceTimeIndexMigration,
  taskDueMigration,
  memoryMigration,
  memoryTypeMigration,
  memoryLinksMigration,
  recentMemoryMigration,
  recentJsonlMigration,
  memoryGraphSettingsMigration,
  modelUsageMigration,
  taskConfirmationMigration,
  taskLifecycleMigration,
  schedulerTimingMigration,
  wikiBrowseMigration,
  conversationRowsMigration,
  diagnosticTimeMigration,
  outputIndexMigration,
  modelUsageSourceMigration,
  eventQueuesMigration,
  accountAvatarsMigration,
  promptObservationMigration,
  followupDraftsMigration,
  localGuestMigration,
];
const latestVersion = migrations.length;
const requiredIndexMigrations = [conversationRowsMigration, eventQueuesMigration];

export function checkCurrentSqliteSchema(database: DatabaseSync): void {
  if (Number(database.prepare('PRAGMA main.user_version').get()?.user_version) !== latestVersion)
    throw new Error('storage_synchronous_schema_unavailable');
  const existingIndex = database.prepare(
    "SELECT 1 FROM main.sqlite_schema WHERE type='index' AND tbl_name='records' AND name=?",
  );
  for (const { indexes } of requiredIndexMigrations) {
    if (indexes.some(({ name }) => !existingIndex.get(name)))
      throw new Error('storage_synchronous_required_index_missing');
  }
  database
    .prepare('SELECT tenant,account,agent,collection,id,revision,value FROM main.records LIMIT 0')
    .get();
  database.prepare('SELECT 1 FROM main.records LIMIT 1').get();
}

export async function migrate(
  database: DatabaseSync,
  options?: Pick<
    SqliteStorageOptions,
    'legacyScope' | 'legacyWorkspaceId' | 'reportStartupMigration'
  >,
): Promise<Pick<SqliteStorageHandle, 'schemaVersion' | 'startup'>> {
  // Use one write transaction for inspection and migration to prevent concurrent initialization.
  database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
  try {
    const version = Number(database.prepare('PRAGMA user_version').get()?.['user_version']);
    if (version < 0 || version > latestVersion) {
      throw new Error(`Unsupported SQLite schema version: ${version}`);
    }
    const existingIndex = database.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?",
    );
    const requiredRepairs = requiredIndexMigrations.flatMap((migration) =>
      version >= migration.version
        ? migration.indexes.filter(({ name }) => !existingIndex.get(name))
        : [],
    );
    const hasSchema =
      version > 0 || !!database.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
    const report = hasSchema ? options?.reportStartupMigration : undefined;
    if (report && version < latestVersion) await report({ phase: 'schema' });
    const createIndexes = async (indexes: readonly { name: string; sql: string }[]) => {
      const pending = indexes.filter(({ name }) => !existingIndex.get(name));
      if (pending.length) await report?.({ phase: 'schema', completed: 0, total: pending.length });
      for (const [index, definition] of pending.entries()) {
        database.exec(definition.sql);
        await report?.({ phase: 'schema', completed: index + 1, total: pending.length });
      }
    };
    // The unpublished Memory branch occupied v12–16 before the release migrations landed.
    if (
      version >= progressPublishedMigration.version &&
      database
        .prepare('SELECT name FROM schema_migrations WHERE version = ?')
        .get(progressPublishedMigration.version)?.['name'] === memoryMigration.name
    ) {
      throw new Error('Unsupported SQLite schema: unpublished Memory preview');
    }
    // The earlier items preview used v9 for Task before the other schema assigned v9 to Progress.
    const previewTask =
      version === progressMigration.version &&
      database
        .prepare('UPDATE schema_migrations SET version = ? WHERE version = ? AND name = ?')
        .run(taskWorkerMigration.version, version, taskWorkerMigration.name).changes === 1;
    // An early preview used v14. Keep saved timestamps and data, renumber the migration, and add the source index.
    const previewTaskDue =
      version === eventSourceTimeIndexMigration.version &&
      database
        .prepare('UPDATE schema_migrations SET version = ? WHERE version = ? AND name = ?')
        .run(taskDueMigration.version, version, taskDueMigration.name).changes === 1;
    // Installed Task previews used v22/v23 before release assigned v22 to model usage.
    const previewConfirmation =
      (version === 22 || version === 23) &&
      database.prepare('SELECT name FROM schema_migrations WHERE version = 22').get()?.['name'] ===
        taskConfirmationMigration.name;
    const previewLifecycle = previewConfirmation && version === 23;
    if (previewLifecycle) {
      const moved = database
        .prepare('UPDATE schema_migrations SET version = ? WHERE version = 23 AND name = ?')
        .run(taskLifecycleMigration.version, taskLifecycleMigration.name);
      if (moved.changes !== 1) throw new Error('Unsupported SQLite Task preview migration');
    }
    if (previewConfirmation) {
      database
        .prepare('UPDATE schema_migrations SET version = ? WHERE version = 22 AND name = ?')
        .run(taskConfirmationMigration.version, taskConfirmationMigration.name);
    }
    // This feature previously shipped the output index as v28 on development databases.
    const previewOutput =
      version === diagnosticTimeMigration.version &&
      database
        .prepare('UPDATE schema_migrations SET version = ? WHERE version = ? AND name = ?')
        .run(outputIndexMigration.version, version, outputIndexMigration.name).changes === 1;
    // Prompt retention previews occupied v30 and v32 before the corresponding release migrations.
    const previewPromptObservation =
      (version === modelUsageSourceMigration.version ||
        version === accountAvatarsMigration.version) &&
      database
        .prepare('UPDATE schema_migrations SET version = ? WHERE version = ? AND name = ?')
        .run(promptObservationMigration.version, version, promptObservationMigration.name)
        .changes === 1;
    const appliedVersion = previewConfirmation
      ? modelUsageMigration.version - 1
      : previewTask || previewTaskDue || previewOutput || previewPromptObservation
        ? version - 1
        : version;
    for (const migration of migrations) {
      if (migration.version <= appliedVersion) continue;
      if (
        (previewOutput && migration === outputIndexMigration) ||
        (previewPromptObservation && migration === promptObservationMigration) ||
        (previewTask && migration === taskWorkerMigration) ||
        (previewTaskDue && migration === taskDueMigration) ||
        (previewConfirmation && migration === taskConfirmationMigration) ||
        (previewLifecycle && migration === taskLifecycleMigration)
      ) {
        database.exec(`PRAGMA user_version = ${migration.version}`);
        continue;
      }
      if ('indexes' in migration) await createIndexes(migration.indexes);
      else database.exec(migration.sql);
      if ('apply' in migration) migration.apply(database, options);
      database
        .prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, new Date().toISOString());
      database.exec(`PRAGMA user_version = ${migration.version}`);
    }
    // Some installations recorded these schema versions before all indexes existed.
    await createIndexes(requiredRepairs);
    database.exec('COMMIT');
    return {
      schemaVersion: latestVersion,
      startup: version === 0 ? 'initialized' : version < latestVersion ? 'migrated' : 'ready',
    };
  } catch (error) {
    // SQLite may already have rolled back after a failed write.
    if (database.isTransaction) database.exec('ROLLBACK');
    throw error;
  }
}
