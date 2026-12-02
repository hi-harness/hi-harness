import { mkdirSync, writeFileSync, readFileSync, linkSync, unlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { NativeSessionBinding, NativeSessionBindings } from './api.js';

/** Host supplies a stable, private state directory shared by its plugin processes. */
export class FileSessionBindings implements NativeSessionBindings {
  private readonly directory: string;
  constructor(directory: string) {
    this.directory = resolve(directory);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
  }
  claim(binding: Readonly<NativeSessionBinding>, create: boolean): void {
    if (
      !binding.harness ||
      !binding.extensionId ||
      !binding.sessionId ||
      !/^[a-f0-9]{64}$/.test(binding.fingerprint)
    )
      throw new Error('Invalid native session binding');
    const key = createHash('sha256')
      .update(JSON.stringify([binding.harness, binding.extensionId, binding.sessionId]))
      .digest('hex');
    const path = join(this.directory, key + '.json');
    if (create) {
      const temporary = join(this.directory, '.' + randomUUID());
      try {
        writeFileSync(temporary, JSON.stringify({ format: 1, fingerprint: binding.fingerprint }), {
          flag: 'wx',
          mode: 0o600,
        });
        try {
          linkSync(temporary, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      } finally {
        try {
          unlinkSync(temporary);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    }
    let stored;
    try {
      stored = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw new Error('Native session configuration binding unavailable');
    }
    if (stored.format !== 1 || stored.fingerprint !== binding.fingerprint)
      throw new Error('Native session configuration mismatch; create a new native session');
  }
}
