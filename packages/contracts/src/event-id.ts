import { createHash } from 'node:crypto';

export function eventIdFromRequestId(requestId: string): string {
  return createHash('sha256').update(requestId).digest('hex');
}
