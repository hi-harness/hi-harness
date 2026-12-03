import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import {
  inspectPrivateCleanupFiles,
  preparePrivateFileDirectory,
  syncPrivateDirectory,
} from './private-file-cleanup.js';
import { identifyPrivateFile, readPrivateBytesFile } from './private-files.js';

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

/** Reserve a new private file, or resume only an exactly matched durable allocation. */
export async function allocateIdentifiedPrivateFile(
  root: string,
  segments: readonly string[],
  name: string,
  operationId: string,
  sidecars: readonly string[],
): Promise<{ location: string; fileKey: string }> {
  const directory = await preparePrivateFileDirectory(root, segments);
  const markerName = `.${name}.ownership`;
  const found = await inspectPrivateCleanupFiles(root, segments, [name, markerName, ...sidecars]);
  const path = join(directory, name);
  const markerPath = join(directory, markerName);
  const existingMarker = found.find((entry) => entry.name === markerName);
  if (existingMarker) {
    const identity = await identifyAllocation(path);
    const content = await readPrivateBytesFile(markerPath, 8192);
    if (
      Buffer.from(content?.bytes ?? []).toString('utf8') !==
        privateFileAllocationReceipt(operationId, identity) ||
      (await identifyAllocation(markerPath)).fileKey !== existingMarker.fileKey
    )
      throw new Error('Private allocation receipt does not match the reservation');
    return identity;
  }
  if (found.length) throw new Error('storage_managed_instance_path_exists');

  const file = await open(path, 'wx', 0o600);
  try {
    const identity = await identifyAllocation(path, file);
    await file.sync();
    // An interruption before a complete receipt leaves an unclaimed file for manual recovery.
    const marker = await open(markerPath, 'wx', 0o600);
    try {
      await marker.writeFile(privateFileAllocationReceipt(operationId, identity));
      await marker.sync();
    } finally {
      await marker.close();
    }
    await syncPrivateDirectory(directory);
    return await identifyAllocation(path, file);
  } finally {
    await file.close();
  }
}
