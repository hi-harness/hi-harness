import { ChannelError } from '@hh/contracts';
import type { GmailChannelOptions, GoogleEndpoints } from './api.js';
import { googleJson, GoogleHttpError } from './http.js';
import { gmailSendScope } from './oauth.js';

/** One authenticated client for collection and tools. Only a definite 401 permits replay. */
export function createGmailClient(
  options: GmailChannelOptions,
  endpoints: GoogleEndpoints,
  signal: AbortSignal,
) {
  async function request(path: string, query: Record<string, string>, body?: unknown) {
    const url = new URL(path, endpoints.api);
    url.search = new URLSearchParams(query).toString();
    const scopes = body === undefined ? [] : [gmailSendScope];
    const perform = (token: string) =>
      googleJson(url, {
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
        signal,
      });
    let token = await options.accessToken(false, scopes);
    try {
      return await perform(token);
    } catch (error) {
      if (error instanceof ChannelError && error.code === 'unauthorized') {
        token = await options.accessToken(true, scopes);
        return perform(token);
      }
      throw error;
    }
  }
  return {
    get: (path: string, query: Record<string, string> = {}) => request(path, query),
    async send(raw: string) {
      try {
        return await request('messages/send', {}, { raw });
      } catch (error) {
        if (
          error instanceof ChannelError &&
          ['unauthorized', 'insufficient_scope'].includes(error.code)
        )
          throw error;
        if (error instanceof GoogleHttpError && error.status < 500) throw error;
        // A dropped response may follow successful delivery. Never silently resend.
        throw new ChannelError('unknown_outcome');
      }
    },
  };
}
export type GmailClient = ReturnType<typeof createGmailClient>;
