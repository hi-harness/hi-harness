import { ChannelError } from '@hh/contracts';
import type { GoogleEndpoints } from './api.js';

export const googleEndpoints: GoogleEndpoints = {
  authorization: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  api: 'https://gmail.googleapis.com/gmail/v1/users/me/',
};
export class GoogleHttpError extends Error {
  constructor(readonly status: number) {
    super(`google_http_${status}`);
  }
}
export function validateEndpoints(endpoints: GoogleEndpoints) {
  for (const value of Object.values(endpoints)) {
    const url = new URL(value);
    if (
      url.username ||
      url.password ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))
    )
      throw new Error('invalid_google_endpoint');
  }
}
export async function googleJson(url: URL | string, init: RequestInit): Promise<unknown> {
  const signal = init.signal
    ? AbortSignal.any([init.signal, AbortSignal.timeout(30_000)])
    : AbortSignal.timeout(30_000);
  const response = await fetch(url, { ...init, signal, redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401) throw new ChannelError('unauthorized');
    throw new GoogleHttpError(response.status);
  }
  if (!response.body) throw new ChannelError('unavailable');
  // Keep body cancellation independent of fetch's internal request lifetime.
  const reader = response.body.pipeThrough(new TransformStream(), { signal }).getReader();
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > 5 * 1024 * 1024) throw new ChannelError('unavailable');
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    await reader.cancel().catch(() => {});
    throw new ChannelError('unavailable');
  }
}
