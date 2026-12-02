import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

export function transformWindowsSecret(
  helper: string,
  protect: boolean,
  key: string,
  bytes: Buffer,
): Promise<Buffer> {
  const entropy = createHash('sha256').update(key).digest('hex');
  return new Promise((resolve, reject) => {
    const child = execFile(
      helper,
      [protect ? '--protect-secret' : '--unprotect-secret', entropy],
      { encoding: 'buffer', timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, output) =>
        error ? reject(new Error('windows_credential_unavailable')) : resolve(output),
    );
    child.stdin!.on('error', () => reject(new Error('windows_credential_unavailable')));
    child.stdin!.end(bytes);
  });
}
