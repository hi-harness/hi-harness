import { createPrivateFile, withPrivateTempDirectory } from '@hi-harness/fs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { systemTool } from './codex.js';
import { installEnvironment } from './environment.js';

const exec = promisify(execFile);

export interface NpmBootstrapOptions {
  signal?: AbortSignal;
  onProgress?: (receivedBytes: number, totalBytes?: number) => void;
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('harness_install_cancelled'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('harness_install_cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Share only the pinned archive across requests. Each install gets a private executable tree. */
export function createNpmBootstrap(
  sha512: string,
  download: (scratch: string, options?: NpmBootstrapOptions) => Promise<Buffer>,
) {
  let archive: Promise<Buffer> | undefined;
  let controller: AbortController | undefined;
  let waiters = 0;
  const listeners = new Set<(receivedBytes: number, totalBytes?: number) => void>();
  async function verifiedArchive(signal: AbortSignal) {
    const onProgress = (receivedBytes: number, totalBytes?: number) => {
      for (const listener of listeners) listener(receivedBytes, totalBytes);
    };
    const bytes = await withPrivateTempDirectory((downloadScratch) =>
      download(downloadScratch, { signal, onProgress }).catch(async (error) => {
        if (signal.aborted) throw error;
        // curl --retry covers transient HTTP errors but misses TLS and connection resets.
        if (![35, 52, 55, 56].includes(Number((error as { code?: unknown })?.code))) throw error;
        await delay(250, undefined, { signal });
        return download(downloadScratch, { signal, onProgress });
      }),
    );
    if (createHash('sha512').update(bytes).digest('base64') !== sha512)
      throw new Error('harness_install_integrity');
    return bytes;
  }
  return async (scratch: string, options: NpmBootstrapOptions = {}) => {
    if (options.signal?.aborted) throw new Error('harness_install_cancelled');
    if (!archive) {
      const current = new AbortController();
      controller = current;
      archive = verifiedArchive(current.signal).then(
        (bytes) => {
          if (controller === current) controller = undefined;
          return bytes;
        },
        (error) => {
          if (controller === current) {
            archive = undefined;
            controller = undefined;
          }
          throw error;
        },
      );
    }
    if (options.onProgress) listeners.add(options.onProgress);
    waiters += 1;
    const currentArchive = archive;
    let bytes: Buffer;
    try {
      bytes = await awaitWithAbort(currentArchive, options.signal);
    } finally {
      if (options.onProgress) listeners.delete(options.onProgress);
      waiters -= 1;
      if (waiters === 0 && options.signal?.aborted && controller) {
        const aborted = currentArchive;
        controller.abort();
        archive = undefined;
        controller = undefined;
        await aborted.catch(() => {});
      }
    }
    if (options.signal?.aborted) throw new Error('harness_install_cancelled');
    const filename = join(scratch, 'npm.tgz');
    const file = await createPrivateFile(filename);
    try {
      await file.writeFile(bytes);
    } finally {
      await file.close();
    }
    try {
      await exec(systemTool('tar'), ['-xf', filename, '-C', scratch], {
        env: installEnvironment(scratch),
        timeout: 120_000,
        windowsHide: true,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (options.signal?.aborted) throw new Error('harness_install_cancelled');
      throw error;
    }
    return join(scratch, 'package/bin/npm-cli.js');
  };
}
