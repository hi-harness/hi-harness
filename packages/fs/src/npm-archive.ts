import { createReadStream } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isLocalRegularFile } from './local.js';

// A validator needs the published bytes only. Never extract, follow links or run package scripts.
export async function readNpmArchive(
  filename: string,
  limits?: { maxFiles: number; maxBytes: number },
): Promise<ReadonlyMap<string, Uint8Array>> {
  if (!isAbsolute(filename) || !(await isLocalRegularFile(filename)))
    throw new Error('Expected a local npm archive: ' + filename);
  return readArchive(filename, limits);
}

export function readOrganizationNpmArchive(bytes: Uint8Array) {
  return readArchive(bytes);
}

async function readArchive(
  input: string | Uint8Array,
  limits?: { maxFiles: number; maxBytes: number },
): Promise<ReadonlyMap<string, Uint8Array>> {
  const { list } = await import('tar');
  const organization = typeof input !== 'string';
  const files = new Map<string, Uint8Array>();
  const seen = new Set<string>();
  let fileCount = 0;
  let total = 0;
  const parser = list({
    strict: true,
    onReadEntry(entry): void {
      const directory = entry.type === 'Directory';
      const path = directory ? entry.path.replace(/\/$/, '') : entry.path;
      const [prefix, ...parts] = path.split('/');
      if (
        prefix !== 'package' ||
        (!directory && (!parts.length || entry.type !== 'File')) ||
        parts.some((part) => !part || part === '.' || part === '..' || /[\\:\0]/.test(part)) ||
        seen.has(path)
      ) {
        return parser.abort(new Error('Invalid or duplicate npm archive entry: ' + entry.path));
      }
      seen.add(path);
      total += entry.size;
      if (!directory) fileCount++;
      // Only the organization payload can exceed the normal per-file limit.
      if (
        organization &&
        path !== 'package' &&
        !/^package\/(?:organization\.hhpack|package\.json|(?:README|LICENSE)(?:\.[a-zA-Z]+)?)$/.test(
          path,
        )
      )
        return parser.abort(new Error('Unexpected organization archive entry'));
      const payload = organization && path === 'package/organization.hhpack';
      // Check the header before buffering file data. Stop the decompressor and input on failure.
      if (
        seen.size > (organization ? 8 : 4096) ||
        entry.size > (payload ? 256 : 8) * 1024 * 1024 ||
        total > (organization ? 264 : 64) * 1024 * 1024 ||
        (limits && (fileCount > limits.maxFiles || total > limits.maxBytes))
      ) {
        return parser.abort(new Error('npm archive exceeds validation limits'));
      }
      if (directory) return;
      const chunks: Buffer[] = [];
      entry.on('data', (chunk) => chunks.push(chunk));
      entry.on('end', () => files.set(parts.join('/'), Buffer.concat(chunks)));
    },
  });
  await pipeline(organization ? Readable.from([input]) : createReadStream(input), parser);
  return files;
}
