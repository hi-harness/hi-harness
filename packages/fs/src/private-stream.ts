import { openRegular } from './open-regular.js';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/** New files in a host-owned private directory. Never accepts product request paths. */
export function createPrivateFile(path: string): Promise<{
  writeFile(data: string | Uint8Array): Promise<void>;
  close(): Promise<void>;
}> {
  if (!isAbsolute(path)) throw new Error('private_path_must_be_absolute');
  return open(path, 'wx+', 0o600);
}

/** Freeze the end of a trusted regular file; reject symlinks and close on early termination. */
export async function* readLocalFileChunks(path: string): AsyncGenerator<Uint8Array> {
  if (!isAbsolute(path)) throw new Error('file_path_must_be_absolute');
  const file = await openRegular(path);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error('file_not_regular');
    if (!stat.size) return;
    const stream = file.createReadStream({ autoClose: false, end: stat.size - 1 });
    for await (const chunk of stream) yield chunk as Buffer;
  } finally {
    await file.close();
  }
}
