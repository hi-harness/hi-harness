import { spawn } from 'node:child_process';
import type { SecretStore } from './ports.js';

export function createKeychainSecretStore(helperPath: string): SecretStore {
  async function invoke(operation: string, key: string, value?: string): Promise<string | null> {
    if (process.platform !== 'darwin') throw new Error('macos_keychain_required');
    return new Promise((resolve, reject) => {
      const child = spawn(helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks: Buffer[] = [];
      let size = 0;
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error('keychain_timeout'));
      }, 30_000);
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          child.kill();
          reject(new Error('invalid_keychain_response'));
        } else chunks.push(chunk);
      });
      child.stderr.resume();
      child.on('error', () => {
        clearTimeout(timeout);
        reject(new Error('keychain_unavailable'));
      });
      child.on('close', (code) => {
        clearTimeout(timeout);
        if (code !== 0) {
          reject(new Error('keychain_unavailable'));
          return;
        }
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            value: string | null;
          };
          resolve(result.value);
        } catch {
          reject(new Error('invalid_keychain_response'));
        }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(
        JSON.stringify({ operation, key, ...(value === undefined ? {} : { value }) }),
      );
    });
  }
  return {
    read: (key) => invoke('read', key),
    async write(key, value) {
      await invoke('write', key, value);
    },
    async delete(key) {
      await invoke('delete', key);
    },
  };
}
