import { readFile } from 'node:fs/promises';

/** Read a packaged UTF-8 resource. */
export function readTextFile(path: string): Promise<string> {
  return readFile(path, 'utf8');
}
