import { isAbsolute, join } from 'node:path';
import { identifyPrivateFile, prepareLocalDatabaseFile } from '@hh/fs';
import { z } from 'zod';
import type { StoragePluginDefinition } from '@hh/plugin-sdk';
import {
  MissingStorageDataError,
  storageFormatKey,
  type StorageFormatRegistration,
  type StorageOpenContext,
} from '@hh/storage/backend';
import type { LegacyCollectionRouting } from '@hh/storage/migration';
import { sqliteFileCleanup } from './cleanup.js';
import {
  allocateManagedSqliteFile,
  resetManagedSqliteFile,
  sqliteDatabaseFile,
  sqliteDefaultInstanceId,
} from './managed.js';
import { attachMemorySqlite } from './memory/index.js';
import { attachPromptCaptureSqlite } from '../../../dist/prompts.js';
import { openSqliteStorage } from './sqlite/database.js';
import {
  assertSqliteMigrationDestination,
  assertSqliteMigrationSource,
  checkSqliteStorage,
  copySqliteToManagedFile,
  sqliteStorageFormat,
} from './sqlite/direct-migration.js';
import { createSqliteMigration } from './sqlite/migration.js';
import { attachModelUsageSqlite } from '../../../dist/usage.js';

export { attachMemorySqlite, attachModelUsageSqlite, attachPromptCaptureSqlite, openSqliteStorage };

const connection = z.strictObject({
  databasePath: z.string().min(1).refine(isAbsolute, 'Database path must be absolute').optional(),
});

function sqlitePath(
  databasePath: string | undefined,
  { dataRoot, instanceId }: StorageOpenContext,
) {
  return (
    databasePath ??
    (instanceId === sqliteDefaultInstanceId
      ? join(dataRoot, 'db', sqliteDatabaseFile)
      : join(dataRoot, 'db', 'instances', instanceId, sqliteDatabaseFile))
  );
}

export function createLegacySqliteFormat(
  routing: LegacyCollectionRouting = {
    legacyCollectionDomains: {
      'conversation-control': 'conversations',
      'memory-idea-suggestions': 'memory',
    },
  },
): StorageFormatRegistration {
  const sqlite: StorageFormatRegistration = {
    ...sqliteStorageFormat,
    ...routing,
    formatComment: 'v1: A single SQLite database per storage instance',
    cleanup: sqliteFileCleanup,
    configSchema: {
      definition: {
        type: 'object',
        additionalProperties: false,
        properties: { databasePath: { type: 'string', title: 'Database path' } },
      },
      parse(value) {
        const { databasePath } = connection.parse(value);
        return databasePath === undefined ? {} : { databasePath };
      },
    },
    managedConfigSchema: {
      definition: { type: 'object', additionalProperties: false, properties: {} },
      parse: z.strictObject({}).parse,
    },
    async provisionManaged(config, context) {
      const { managedOperationId: _operationId, ...openContext } = context;
      const expectedIdentity = await allocateManagedSqliteFile(config, context);
      const backend = await sqlite.create(config, {
        ...openContext,
        mode: 'provision-managed',
        expectedIdentity,
      });
      try {
        const actual = await backend.migration?.identify();
        if (
          actual?.location !== expectedIdentity.location ||
          actual.fileKey !== expectedIdentity.fileKey
        )
          throw new Error('Managed SQLite allocation identity changed');
        return backend;
      } catch (error) {
        await backend.close();
        throw error;
      }
    },
    canCopyManagedFrom(source, method) {
      return (
        (method === 'logical' || method === 'physical') &&
        storageFormatKey(source) === storageFormatKey(sqliteStorageFormat)
      );
    },
    async provisionManagedCopy(config, context, source, options = {}) {
      const method = options.method ?? 'logical';
      if (method !== 'logical' && method !== 'physical')
        throw new Error('storage_migration_unsupported_method');
      assertSqliteMigrationSource(source);
      const expectedIdentity = await allocateManagedSqliteFile(config, context);
      await assertSqliteMigrationDestination(source, expectedIdentity);
      await resetManagedSqliteFile(config, context, expectedIdentity);

      if (method === 'logical') {
        const schema = await openSqliteStorage(
          {
            dataRoot: context.dataRoot,
            databasePath: expectedIdentity.location,
            exclusive: true,
          },
          'provision-managed',
          expectedIdentity,
        );
        await schema.close();
      }
      await copySqliteToManagedFile(source, expectedIdentity, options);
      return sqlite.create(config, { ...context, mode: 'provision-managed', expectedIdentity });
    },
    async identify(value, context) {
      const { databasePath } = connection.parse(value);
      const path = await prepareLocalDatabaseFile(sqlitePath(databasePath, context), {
        mustExist: true,
      }).catch((error: unknown) => {
        if (error instanceof Error && error.message === 'database_file_missing')
          throw new MissingStorageDataError({ cause: error });
        throw error;
      });
      return identifyPrivateFile(path);
    },
    async create(value, context) {
      const { databasePath } = connection.parse(value);
      const { dataRoot, instanceId: _instanceId, mode, expectedIdentity, ...options } = context;
      const storage = await openSqliteStorage(
        {
          dataRoot,
          ...options,
          databasePath: sqlitePath(databasePath, context),
        },
        mode,
        expectedIdentity,
        routing,
      );
      try {
        const intelligence = {
          usage: attachModelUsageSqlite(storage),
          prompts: attachPromptCaptureSqlite(storage),
          memory: await attachMemorySqlite(storage),
        };
        const migration = await createSqliteMigration(storage, sqliteStorageFormat);
        const { runSqlite, runSqliteControl, replication, synchronousWrites, ...service } = storage;
        return {
          storage: { ...service, intelligence },
          migration,
          replication,
          synchronousWrites,
          check: () => checkSqliteStorage(storage, migration),
          close: storage.close,
        };
      } catch (error) {
        await storage.close();
        throw error;
      }
    },
  };
  return sqlite;
}

export const sqliteV1StoragePlugin = {
  manifest: {
    id: 'sqlite-storage-v1-fixture',
    kind: 'storage',
    version: '1',
    contractVersion: 1,
    implementation: 'implemented',
    name: 'Legacy SQLite test fixture',
  },
  create: () => [createLegacySqliteFormat()],
} satisfies StoragePluginDefinition;
