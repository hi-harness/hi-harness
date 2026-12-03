import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ApplicationError,
  storageInstancesCommandSchema,
  type StorageInstancesController,
} from '@hh/contracts';

export const hostStoragePath = '/_hh/runtime/storage-instances';
const maxBodyBytes = 64 * 1024;
const digest = (value: string) => createHash('sha256').update(value).digest();

export interface HostStorageControl {
  readonly token: string;
  readonly controller: StorageInstancesController;
}

function send(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

async function readCommand(request: IncomingMessage) {
  if (request.headers['content-type']?.split(';', 1)[0]?.trim() !== 'application/json')
    throw new ApplicationError('invalid_request', 'Invalid storage command');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > maxBodyBytes) throw new ApplicationError('too_large', 'Storage command too large');
    chunks.push(bytes);
  }
  try {
    return storageInstancesCommandSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    throw new ApplicationError('invalid_request', 'Invalid storage command');
  }
}

const failureStatus: Partial<Record<ApplicationError['code'], number>> = {
  invalid_request: 400,
  conflict: 409,
  forbidden: 403,
  not_found: 404,
  too_large: 413,
  unavailable: 503,
};

export function createHostStorageHandler({ token, controller }: HostStorageControl) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid installed storage capability');
  const expected = digest(`Bearer ${token}`);
  return async function handle(request: IncomingMessage, response: ServerResponse) {
    if (
      request.headers.origin !== undefined ||
      !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '') ||
      !timingSafeEqual(expected, digest(request.headers.authorization ?? ''))
    ) {
      send(response, 404, { error: 'not_found' });
      return;
    }
    if (request.method !== 'POST' || request.url !== hostStoragePath) {
      send(response, 404, { error: 'not_found' });
      return;
    }
    try {
      send(response, 200, await controller.execute(await readCommand(request)));
    } catch (error) {
      const code = error instanceof ApplicationError ? error.code : 'unavailable';
      const status = failureStatus[code] ?? 503;
      if (status === 413) response.setHeader('Connection', 'close');
      send(response, status, { error: failureStatus[code] ? code : 'unavailable' });
    }
  };
}
