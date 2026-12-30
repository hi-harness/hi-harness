import type { IngestionClient } from './api.js';
import type { ChatTransport } from './chat.js';
import { createTimeoutSignal } from './runtime-compat.js';

function localRequest(options: { url: string; token: string }) {
  const base = new URL(options.url);
  if (
    base.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(base.hostname) ||
    base.username ||
    base.password
  )
    throw new Error('local_gateway_required');
  return async (path: string, method = 'GET', input?: unknown): Promise<unknown> => {
    const timeout = createTimeoutSignal(60_000);
    try {
      const response = await fetch(new URL(path, base), {
        method,
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
        signal: timeout.signal,
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`gateway_http_${response.status}`);
      return response.json();
    } finally {
      timeout.cleanup();
    }
  };
}

export function createIngestionClient(
  options: { url: string; token: string } | Pick<ChatTransport, 'request'>,
): IngestionClient {
  const transport = 'request' in options ? options : { request: localRequest(options) };
  const request = <T>(path: string, method?: 'GET' | 'POST', input?: unknown) =>
    transport.request(path, method, input) as Promise<T>;
  const connection = (id: string, action: string) =>
    `/v1/connections/${encodeURIComponent(id)}/${action}`;
  return {
    authorize: (id) => request(connection(id, 'authorize'), 'POST'),
    authorizationStatus: (id) => request(`/v1/authorization/${encodeURIComponent(id)}`),
    async revoke(id) {
      await request(connection(id, 'revoke'), 'POST');
    },
    connections: () => request('/v1/connections'),
    connect: (id) => request(connection(id, 'connect'), 'POST'),
    async disconnect(id) {
      await request(connection(id, 'disconnect'), 'POST');
    },
    async sync(id) {
      await request(connection(id, 'sync'), 'POST');
    },
    ingest: (id, input) => request(connection(id, 'ingest'), 'POST', input),
    events(query) {
      const search = new URLSearchParams({
        limit: String(query.limit),
        ...(query.cursor ? { cursor: query.cursor } : {}),
      });
      return request(`/v1/events?${search}`);
    },
    event: (id) => request(`/v1/events/${encodeURIComponent(id)}`),
    eventRequest: (id) => request(`/v1/events/${encodeURIComponent(id)}/request`),
    retry: (id) => request(`/v1/events/${encodeURIComponent(id)}/retry`, 'POST', {}),
    deliver: (id) => request(`/v1/events/${encodeURIComponent(id)}/deliver`, 'POST', {}),
    deliveryStatus: () => request('/v1/delivery'),
  };
}
