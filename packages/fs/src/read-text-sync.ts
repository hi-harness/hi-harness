import { readFileSync } from 'node:fs';
/** Small trusted startup files for native loaders that require synchronous registration. */
export function readTextFileSync(path: string): string {
  return readFileSync(path, 'utf8');
}
