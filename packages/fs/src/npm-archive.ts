import { isAbsolute } from 'node:path';
import { isLocalRegularFile } from './local.js';

// A validator needs the published bytes only. Never extract, follow links or run package scripts.
export async function readNpmArchive(filename: string): Promise<ReadonlyMap<string, Uint8Array>> {
  if (!isAbsolute(filename) || !(await isLocalRegularFile(filename)))
    throw new Error('Expected a local npm archive: ' + filename);
  const { list } = await import('tar');
  const files = new Map<string, Uint8Array>();
  const seen = new Set<string>();
  let total = 0;
  let invalid: string | undefined;
  await list({
    file: filename,
    strict: true,
    onReadEntry(entry) {
      if (invalid) return;
      const directory = entry.type === 'Directory';
      const path = directory ? entry.path.replace(/\/$/, '') : entry.path;
      const [prefix, ...parts] = path.split('/');
      if (
        prefix !== 'package' ||
        (!directory && (!parts.length || entry.type !== 'File')) ||
        parts.some((part) => !part || part === '.' || part === '..' || /[\\:\0]/.test(part)) ||
        seen.has(path)
      ) {
        invalid = 'Invalid or duplicate npm archive entry: ' + entry.path;
        return;
      }
      seen.add(path);
      total += entry.size;
      if (seen.size > 4096 || entry.size > 8 * 1024 * 1024 || total > 64 * 1024 * 1024) {
        invalid = 'npm archive exceeds validation limits';
        return;
      }
      if (directory) return;
      const chunks: Buffer[] = [];
      entry.on('data', (chunk) => chunks.push(chunk));
      entry.on('end', () => files.set(parts.join('/'), Buffer.concat(chunks)));
    },
  });
  if (invalid) throw new Error(invalid);
  return files;
}
