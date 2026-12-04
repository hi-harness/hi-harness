import { join } from 'node:path';
import {
  inspectPrivateCleanupFiles,
  privateFileAllocationReceipt,
  readPrivateBytesFile,
  removeIdentifiedPrivateFiles,
} from '@hh/fs';
import type {
  StorageCleanupContext,
  StorageCleanupFile,
  StorageConnectionConfig,
  StorageFileCleanup,
} from '@hh/storage/backend';
import {
  sqliteDatabaseFile as database,
  sqliteDefaultInstanceId,
  sqliteManagedDirectory,
  sqliteOwnershipFile as ownership,
  sqliteSidecarFiles,
} from './managed.js';

const databaseFiles = [...sqliteSidecarFiles, database];
const managedFiles = [...databaseFiles, ownership];

function cleanupTarget(config: StorageConnectionConfig, context: StorageCleanupContext) {
  if (context.formerPrimary) {
    if (
      context.instanceId !== sqliteDefaultInstanceId ||
      Object.keys(config).length !== 0 ||
      context.provisionOperationId !== undefined ||
      context.expectedIdentity.location !== join(context.dataRoot, 'db', database)
    )
      throw new Error('SQLite cleanup requires the original default database');
    return { segments: ['db'], names: databaseFiles };
  }
  const segments = sqliteManagedDirectory(config, context.instanceId);
  if (context.expectedIdentity.location !== join(context.dataRoot, ...segments, database))
    throw new Error('SQLite cleanup location changed');
  return { segments, names: managedFiles };
}

function assertOwnedFiles(
  context: StorageCleanupContext,
  segments: readonly string[],
  names: readonly string[],
  files: readonly StorageCleanupFile[],
) {
  const main = files.find(({ name }) => name === database);
  if (
    files.some(({ name }) => name !== ownership) &&
    main?.fileKey !== context.expectedIdentity.fileKey
  )
    throw new Error('SQLite cleanup database identity changed');
  if (
    context.protectedIdentities.some(
      ({ location, fileKey }) =>
        names.some((name) => location === join(context.dataRoot, ...segments, name)) ||
        (fileKey && files.some((file) => file.fileKey === fileKey)),
    )
  )
    throw new Error('SQLite cleanup aliases active storage');
}

function ownershipContents(context: StorageCleanupContext): string {
  if (!context.provisionOperationId)
    throw new Error('SQLite cleanup requires the allocation operation');
  return privateFileAllocationReceipt(context.provisionOperationId, context.expectedIdentity);
}

export const sqliteFileCleanup: StorageFileCleanup = {
  allowsFormerPrimary: true,
  async inspect(config, context) {
    const { segments, names } = cleanupTarget(config, context);
    const files = await inspectPrivateCleanupFiles(context.dataRoot, segments, names);
    assertOwnedFiles(context, segments, names, files);
    if (files.some(({ name }) => name === ownership)) {
      const marker = await readPrivateBytesFile(
        join(context.dataRoot, ...segments, ownership),
        8192,
      );
      if (!marker || !Buffer.from(marker.bytes).equals(Buffer.from(ownershipContents(context))))
        throw new Error('SQLite cleanup allocation receipt changed');
    }
    return files;
  },
  async remove(config, context, files) {
    const { segments, names } = cleanupTarget(config, context);
    assertOwnedFiles(context, segments, names, files);
    const contents = files.some(({ name }) => name === ownership)
      ? { [ownership]: ownershipContents(context) }
      : undefined;
    await removeIdentifiedPrivateFiles(
      context.dataRoot,
      segments,
      names,
      context.operationId,
      files,
      contents,
    );
  },
};
