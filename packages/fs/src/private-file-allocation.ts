import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import {
  inspectPrivateCleanupFiles,
  preparePrivateFileDirectory,
  syncPrivateDirectory,
} from './private-file-cleanup.js';
import {
  identifyPrivateFile,
  identifyPrivatePublicationPair,
  readPrivateBytesFile,
} from './private-files.js';

async function identifyAllocation(path: string, file?: FileHandle) {
  const identity = await identifyPrivateFile(path, file);
  if (identity.location !== path || !identity.fileKey)
    throw new Error('Expected a stable private allocation identity');
  return { ...identity, fileKey: identity.fileKey };
}

export function privateFileAllocationReceipt(
  operationId: string,
  { location, fileKey }: { location: string; fileKey: string },
) {
  return JSON.stringify({ version: 1, operationId, location, fileKey }) + '\n';
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
}

async function identifyPublished(path: string, reservation: string) {
  return (await exists(reservation))
    ? identifyPrivatePublicationPair(path, reservation)
    : identifyAllocation(path);
}

async function resumeReservation(path: string): Promise<FileHandle> {
  return open(path, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
    return open(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  });
}

async function verifyReceipt(path: string, reservation: string, expected: string): Promise<void> {
  const before = await identifyPublished(path, reservation);
  const content = await readPrivateBytesFile(path, 8192);
  if (
    Buffer.from(content?.bytes ?? []).toString('utf8') !== expected ||
    (await identifyPublished(path, reservation)).fileKey !== before.fileKey
  )
    throw new Error('Private allocation receipt does not match the reservation');
}

/** Reserve a new private file, or resume only an exactly matched durable allocation. */
export async function allocateIdentifiedPrivateFile(
  root: string,
  segments: readonly string[],
  name: string,
  operationId: string,
  sidecars: readonly string[],
): Promise<{ location: string; fileKey: string }> {
  if (!/^[a-zA-Z0-9_.-]{1,149}$/.test(name) || name === '.' || name === '..')
    throw new Error('Invalid private allocation filename');
  const directory = await preparePrivateFileDirectory(root, segments);
  const path = join(directory, name);
  const markerPath = join(directory, `.${name}.ownership`);
  const key = createHash('sha256')
    .update(JSON.stringify([name, operationId]))
    .digest('hex');
  const reservationName = `.allocation-${key}`;
  const reservationPath = join(directory, reservationName);
  const reservedFile = join(reservationPath, 'file');
  const reservedReceipt = join(reservationPath, 'receipt');
  const alreadyPublished = await exists(path);
  const hasMarker = await exists(markerPath);
  const foundSidecars = await inspectPrivateCleanupFiles(root, segments, sidecars);
  if ((alreadyPublished && !hasMarker) || (!alreadyPublished && foundSidecars.length))
    throw new Error('storage_managed_instance_path_exists');

  if (alreadyPublished && !(await exists(reservationPath))) {
    const identity = await identifyAllocation(path);
    await verifyReceipt(
      markerPath,
      reservedReceipt,
      privateFileAllocationReceipt(operationId, identity),
    );
    return identity;
  }

  await preparePrivateFileDirectory(root, [...segments, reservationName]);
  if (!hasMarker) {
    const file = await resumeReservation(reservedFile);
    try {
      await identifyAllocation(reservedFile, file);
      if ((await file.stat()).size) throw new Error('Private allocation reservation is not empty');
      await file.sync();
    } finally {
      await file.close();
    }
    await syncPrivateDirectory(reservationPath);
  }

  const reserved = alreadyPublished
    ? await identifyPublished(path, reservedFile)
    : await identifyAllocation(reservedFile);
  const identity = { location: path, fileKey: reserved.fileKey };
  const receipt = privateFileAllocationReceipt(operationId, identity);

  if (!hasMarker) {
    const marker = await resumeReservation(reservedReceipt);
    try {
      await identifyAllocation(reservedReceipt, marker);
      const existing = await readPrivateBytesFile(reservedReceipt, 8192);
      if (!receipt.startsWith(Buffer.from(existing?.bytes ?? []).toString('utf8')))
        throw new Error('Private allocation receipt does not match the reservation');
      await marker.truncate(0);
      await marker.writeFile(receipt);
      await marker.sync();
    } finally {
      await marker.close();
    }
    await syncPrivateDirectory(reservationPath);
    await link(reservedReceipt, markerPath);
  }
  await verifyReceipt(markerPath, reservedReceipt, receipt);
  // Make the receipt durable before publishing the final name without replacing any existing file.
  await syncPrivateDirectory(directory);
  if (!alreadyPublished) await link(reservedFile, path);
  const published = await identifyPublished(path, reservedFile);
  if (published.fileKey !== identity.fileKey)
    throw new Error('Private allocation identity changed during publication');
  await syncPrivateDirectory(directory);

  if (await exists(reservedReceipt)) await unlink(reservedReceipt);
  if (await exists(reservedFile)) await unlink(reservedFile);
  await syncPrivateDirectory(reservationPath);
  await rmdir(reservationPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
  });
  await syncPrivateDirectory(directory);
  return identifyAllocation(path);
}
