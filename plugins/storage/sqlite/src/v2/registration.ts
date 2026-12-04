import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  allocateIdentifiedPrivateFile,
  identifyPrivateFile,
  listPrivateDirectoryEntries,
  localFileSize,
  privateFileAllocationReceipt,
  readPrivateBytesFile,
  resolvePrivateDirectory,
  updatePrivateTextFile,
} from '@hh/fs';
import {
  MissingStorageDataError,
  StorageCheckError,
  type StorageCheckResult,
  type StorageFormatKey,
  type StorageFormatRegistration,
  type StorageManagedProvisionContext,
  type StorageOpenContext,
} from '@hh/storage/backend';
import {
  storageMigrationIdentityMatches,
  type StorageMigrationIdentity,
  type StorageMigrationMethod,
} from '@hh/storage/migration';
import { z } from 'zod';
import { countSqliteTables, inspectSqliteUsage } from '../local-inspection.js';
import { countSqliteMigrationRows } from '../sqlite/migration-data.js';
import { sqliteV2Cleanup } from './cleanup.js';
import {
  openSqliteV2Layout,
  sqliteV2AgentDomains,
  sqliteV2Files,
  type SqliteV2Layout,
} from './layout.js';
import {
  copySqliteV2Logical,
  inspectSqliteV2Data,
  isSqliteV2MigrationSource,
  registerSqliteV2MigrationSource,
} from './logical-copy.js';
import { identifyLegacySqlite, inspectLegacySqlite, legacySqliteFormat } from './legacy-file.js';
import { copySqliteV1LogicalToV2 } from './logical-migration.js';
import { copySqliteV1FileToV2 } from './physical-import.js';
import { createSqliteV2Storage } from './storage.js';
import { SqliteV2SynchronousStorage } from './synchronous.js';

const configSchema = {
  definition: { type: 'object', additionalProperties: false, properties: {} },
  parse: z.strictObject({}).parse,
} as const;
const selector = z.strictObject({
  operationId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
  directory: z.string().regex(/^layout-[a-f0-9-]{36}$/),
  fileKey: z.string().min(1).max(4096),
});
const reservationName = 'layout-reservation';
const emptyLayoutName = 'layout-00000000-0000-4000-8000-000000000000';
const selectorName = 'layout.json';
const metadataLimit = 8192;

function isLegacyLogicalCopy(source: StorageFormatKey, method: StorageMigrationMethod) {
  return (
    source.type === 'standard' &&
    source.format === 'sqlite' &&
    source.formatVersion === 1 &&
    method === 'logical'
  );
}

function instanceSegments(context: StorageOpenContext) {
  if (!/^standard-sqlite-v?2-(?!000)\d{3}$/.test(context.instanceId))
    throw new Error('SQLite v2 requires an application-managed instance');
  return ['db', 'instances', context.instanceId];
}

async function inspectLayout(context: StorageOpenContext) {
  const root = join(context.dataRoot, ...instanceSegments(context));
  const canonical = await resolvePrivateDirectory(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new MissingStorageDataError({ cause: error });
    throw error;
  });
  if (canonical !== root) throw new Error('Invalid SQLite v2 instance directory');
  const record = await readPrivateBytesFile(join(root, selectorName), metadataLimit);
  if (!record) throw new MissingStorageDataError();
  const selected = selector.parse(JSON.parse(Buffer.from(record.bytes).toString('utf8')));
  const reservation = await identifyPrivateFile(join(root, reservationName));
  const marker = await readPrivateBytesFile(
    join(root, `.${reservationName}.ownership`),
    metadataLimit,
  );
  if (
    !reservation.fileKey ||
    !marker ||
    Buffer.from(marker.bytes).toString('utf8') !==
      privateFileAllocationReceipt(selected.operationId, {
        ...reservation,
        fileKey: reservation.fileKey,
      })
  )
    throw new Error('SQLite v2 instance reservation changed');
  const directory = join(root, selected.directory);
  if ((await resolvePrivateDirectory(directory)) !== directory)
    throw new Error('Invalid SQLite v2 layout directory');
  const location = join(directory, sqliteV2Files.shared.name);
  const identity = await identifyPrivateFile(location);
  if (
    identity.location !== location ||
    identity.fileKey !== selected.fileKey ||
    (context.expectedIdentity &&
      !storageMigrationIdentityMatches(context.expectedIdentity, identity))
  )
    throw new Error('storage_database_identity_changed');
  return { directory, operationId: selected.operationId, identity };
}

async function inspectSplitUsage(directory: string, sharedFile: string) {
  const paths = [sharedFile];
  for (const name of await listPrivateDirectoryEntries(directory)) {
    if (!/^pa-[a-f0-9]{64}$/.test(name)) continue;
    const agent = join(directory, name);
    if ((await resolvePrivateDirectory(agent)) !== agent)
      throw new Error('Invalid SQLite v2 PA directory');
    paths.push(...sqliteV2AgentDomains.map((domain) => join(agent, sqliteV2Files[domain].name)));
  }
  return inspectSqliteUsage(paths);
}

async function checkLayout(layout: SqliteV2Layout): Promise<StorageCheckResult> {
  await layout.check();
  let mainBytes = 0;
  let walBytes = 0;
  let rowCount = 0;
  for (const file of [
    layout.shared,
    ...layout.listAgents().flatMap((agent) => Object.values(agent.files)),
  ]) {
    const bytes = await localFileSize(file.path);
    if (bytes === null) throw new StorageCheckError('storage_check_file_missing', {});
    mainBytes += bytes;
    walBytes += (await localFileSize(file.path + '-wal')) ?? 0;
    if (file.database.prepare('PRAGMA main.quick_check').get()?.quick_check !== 'ok')
      throw new StorageCheckError('storage_check_integrity_failed', {});
    if (file.database.prepare('PRAGMA main.foreign_key_check').get())
      throw new StorageCheckError('storage_check_foreign_key_failed', {});
    rowCount += countSqliteMigrationRows(file.database);
  }
  return { schemaVersion: layout.schemaVersion, mainBytes, walBytes, rowCount };
}

async function checkEmptyLayout(layout: SqliteV2Layout) {
  await checkLayout(layout);
  if (
    layout.listAgents().length ||
    countSqliteMigrationRows(layout.shared.database, ['storage_metadata'])
  )
    throw new StorageCheckError('storage_empty_startup_check_failed', {});
}

async function reopenSelected(
  selected: Awaited<ReturnType<typeof inspectLayout>>,
  exclusive: boolean,
  checkEmpty = false,
) {
  const layout = await openSqliteV2Layout(selected.directory, 'reopen', selected.operationId);
  try {
    if (!storageMigrationIdentityMatches(selected.identity, await requireIdentity(layout)))
      throw new Error('storage_database_identity_changed');
    if (checkEmpty) await checkEmptyLayout(layout);
    return makeBackend(layout, exclusive);
  } catch (error) {
    await layout.close();
    throw error;
  }
}

async function unsupportedCopy(): Promise<never> {
  throw new Error('storage_migration_unsupported_method');
}

async function requireIdentity(layout: SqliteV2Layout): Promise<StorageMigrationIdentity> {
  const expected = layout.shared.identity;
  const actual = await identifyPrivateFile(expected.location);
  if (!storageMigrationIdentityMatches(expected, actual))
    throw new Error('storage_migration_identity_changed');
  return expected;
}

function makeBackend(layout: SqliteV2Layout, exclusive: boolean) {
  const synchronous = new SqliteV2SynchronousStorage(layout, exclusive);
  const { storage, invalidateReadCaches } = createSqliteV2Storage(layout, {
    execution: synchronous.execution,
    ensureAgent: synchronous.ensureAgent.bind(synchronous),
    beforeClose: async () => synchronous.stop(),
  });
  synchronous.setCacheInvalidation(invalidateReadCaches);
  const migration = {
    identify: () => requireIdentity(layout),
    inspect: () => inspectSqliteV2Data(layout),
    snapshot: unsupportedCopy,
    restore: unsupportedCopy,
  };
  registerSqliteV2MigrationSource(migration, layout);
  return {
    storage,
    migration,
    synchronousWrites: synchronous.writes,
    inspectUsage() {
      const files = [
        layout.shared,
        ...layout.listAgents().flatMap(({ files }) => Object.values(files)),
      ];
      return inspectSqliteUsage(
        files.map(({ path }) => path),
        files.reduce((count, { database }) => count + countSqliteTables(database), 0),
      );
    },
    check: () => checkLayout(layout),
    close: storage.close,
  };
}

/** Build an unpublished copy in a private attempt directory. A retry never alters an older copy. */
export async function provisionSqliteV2Copy(
  context: StorageManagedProvisionContext,
  copy: (layout: SqliteV2Layout) => Promise<void>,
  directory = 'layout-' + randomUUID(),
) {
  if (!context.exclusive) throw new Error('Managed SQLite v2 copy requires an exclusive owner');
  const segments = instanceSegments(context);
  const root = join(context.dataRoot, ...segments);
  await allocateIdentifiedPrivateFile(
    context.dataRoot,
    segments,
    reservationName,
    context.managedOperationId,
    [],
  );
  const layout = await openSqliteV2Layout(
    join(root, directory),
    'create',
    context.managedOperationId,
  );
  try {
    await copy(layout);
    const backend = makeBackend(layout, true);
    await updatePrivateTextFile(
      join(root, selectorName),
      (current) => {
        if (
          current &&
          selector.parse(JSON.parse(current)).operationId !== context.managedOperationId
        )
          throw new Error('SQLite v2 instance reservation changed');
        return (
          JSON.stringify({
            directory,
            operationId: context.managedOperationId,
            fileKey: layout.shared.identity.fileKey,
          }) + '\n'
        );
      },
      metadataLimit,
    );
    return backend;
  } catch (error) {
    await layout.close();
    throw error;
  }
}

export const sqliteV2StorageFormat: StorageFormatRegistration = {
  type: 'standard',
  format: 'sqlite',
  formatVersion: 2,
  formatComment: 'v2: SQLite files split by account, assistant, and data domain',
  configSchema,
  managedConfigSchema: configSchema,
  cleanup: sqliteV2Cleanup,
  async inspectLocal(config, context, includeUsage) {
    configSchema.parse(config);
    const { directory, identity } = await inspectLayout(context);
    const usage = includeUsage
      ? await inspectSplitUsage(directory, identity.location).catch(() => undefined)
      : undefined;
    return { directory, ...(usage && { usage }) };
  },
  fileUpgrade: {
    source: legacySqliteFormat,
    inspectLocal: inspectLegacySqlite,
    identify: identifyLegacySqlite,
    copy(config, context, source, options) {
      configSchema.parse(config);
      return provisionSqliteV2Copy(context, async (layout) => {
        await copySqliteV1FileToV2(layout, source, options);
      });
    },
  },
  async provisionManaged(config, context) {
    configSchema.parse(config);
    const selected = await inspectLayout(context).catch((error: unknown) => {
      if (error instanceof MissingStorageDataError) return undefined;
      throw error;
    });
    if (selected) {
      if (
        selected.operationId !== context.managedOperationId ||
        selected.directory !== join(context.dataRoot, ...instanceSegments(context), emptyLayoutName)
      )
        throw new Error('SQLite v2 instance reservation changed');
      return reopenSelected(selected, context.exclusive === true, true);
    }
    // Use a stable directory for empty initialization. Managed copies keep their
    // own random attempt directories and can never be selected as an empty target.
    return provisionSqliteV2Copy(context, checkEmptyLayout, emptyLayoutName);
  },
  canCopyManagedFrom(source, method) {
    return (
      isLegacyLogicalCopy(source, method) ||
      (source.type === 'standard' &&
        source.format === 'sqlite' &&
        source.formatVersion === 2 &&
        method === 'logical')
    );
  },
  managedCopyReplacesSource: isLegacyLogicalCopy,
  async provisionManagedCopy(config, context, source, options = {}) {
    configSchema.parse(config);
    if ((options.method ?? 'logical') !== 'logical')
      throw new Error('storage_migration_unsupported_method');
    return provisionSqliteV2Copy(context, async (layout) => {
      if (isSqliteV2MigrationSource(source)) await copySqliteV2Logical(layout, source, options);
      else await copySqliteV1LogicalToV2(layout, source, options);
    });
  },
  async identify(config, context) {
    configSchema.parse(config);
    return (await inspectLayout(context)).identity;
  },
  async create(config, context) {
    configSchema.parse(config);
    return reopenSelected(await inspectLayout(context), context.exclusive === true);
  },
};
