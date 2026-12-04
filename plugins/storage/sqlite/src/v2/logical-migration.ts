import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  createPrivateFile,
  createPrivateTempDirectory,
  identifyPrivateFile,
  removeDirectory,
} from '@hh/fs';
import { storageFormatKey } from '@hh/storage/backend';
import {
  storageMigrationAliases,
  storageMigrationFingerprintMatches,
  storageMigrationIdentityMatches,
  type StorageMigrationBackend,
  type StorageMigrationSnapshot,
} from '@hh/storage/migration';
import { legacySqliteFormat } from './legacy-file.js';
import type { SqliteV2Layout } from './layout.js';
import type { SqliteV2MigrationOptions } from './logical-import.js';
import { copySqliteV1FileToV2 } from './physical-import.js';

async function writeSnapshot(snapshot: StorageMigrationSnapshot, filename: string): Promise<void> {
  if (!Number.isSafeInteger(snapshot.byteLength) || snapshot.byteLength < 1)
    throw new Error('storage_migration_invalid_snapshot_size');
  const file = await createPrivateFile(filename);
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    for await (const chunk of snapshot.bytes()) {
      if (
        !(chunk instanceof Uint8Array) ||
        chunk.byteLength === 0 ||
        bytes + chunk.byteLength > snapshot.byteLength
      )
        throw new Error('storage_migration_invalid_snapshot_chunk');
      bytes += chunk.byteLength;
      hash.update(chunk);
      await file.writeFile(chunk);
    }
  } finally {
    await file.close();
  }
  if (bytes !== snapshot.byteLength || hash.digest('hex') !== snapshot.sha256)
    throw new Error('storage_migration_snapshot_checksum_mismatch');
}

/** The legacy plug-in produces a consistent snapshot through the generic backend contract. */
export async function copySqliteV1LogicalToV2(
  layout: SqliteV2Layout,
  source: StorageMigrationBackend,
  options?: SqliteV2MigrationOptions,
) {
  const original = await source.identify();
  if (storageMigrationAliases(original, layout.shared.identity))
    throw new Error('storage_migration_alias');
  const snapshot = await source.snapshot();
  try {
    if (storageFormatKey(snapshot.format) !== storageFormatKey(legacySqliteFormat))
      throw new Error('storage_migration_incompatible_format');
    if (!storageMigrationIdentityMatches(original, snapshot.sourceIdentity))
      throw new Error('storage_migration_identity_changed');
    const directory = await createPrivateTempDirectory('hh-storage-split-snapshot-');
    try {
      const filename = join(directory, 'source.sqlite');
      await writeSnapshot(snapshot, filename);
      const identity = await identifyPrivateFile(filename);
      if (!identity.fileKey) throw new Error('storage_migration_snapshot_identity_changed');
      const result = await copySqliteV1FileToV2(
        layout,
        { location: identity.location, fileKey: identity.fileKey },
        {
          ...options,
          onSourceFingerprint(fingerprint) {
            if (!storageMigrationFingerprintMatches(fingerprint, snapshot.fingerprint))
              throw new Error('storage_migration_snapshot_fingerprint_mismatch');
          },
        },
      );
      if (!storageMigrationFingerprintMatches(snapshot.fingerprint, await source.inspect()))
        throw new Error('storage_migration_source_changed');
      if (!storageMigrationIdentityMatches(original, await source.identify()))
        throw new Error('storage_migration_identity_changed');
      return result;
    } finally {
      await removeDirectory(directory);
    }
  } finally {
    await snapshot.close();
  }
}
