import { createChatClient, type ChatTransport } from '../chat.js';
import { createGatewayClient } from '../client.js';
import { createDeviceClient } from '../device.js';
import { createIngestionClient } from '../ingestion.js';
import { createMemoryClient } from '../memory.js';

export const stringOption = { type: 'string' } as const;

export function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(name + ' is required');
  return value;
}

export function recordId(value: string | undefined, name: string) {
  const id = required(value, name).trim();
  if (id === '.' || id === '..' || (name === 'TASK_ID' && id === 'counts'))
    throw new Error('Invalid ' + name);
  return id;
}

export function singleId(positionals: string[], name: string) {
  if (positionals.length !== 1) throw new Error('Expected one ' + name);
  return recordId(positionals[0], name);
}

export function count(value: string, name: string, min: number, max: number): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max)
    throw new Error(name + ' must be an integer between ' + min + ' and ' + max);
  return number;
}

// Installation waits for the host's probe. Keep the longer deadlines local to
// these CLI operations and leave the SDK's normal request policy intact.
function hostDeadline(path: string, method: string) {
  if (path === '/v1/harness-installations' || path.startsWith('/v1/harness-installations/')) {
    if (path.endsWith('/progress')) return AbortSignal.timeout(3_000);
    if (method === 'POST')
      return AbortSignal.timeout(path.endsWith('/dsh/install') ? 3_000_000 : 1_200_000);
    return AbortSignal.timeout(60_000);
  }
  if (
    path.startsWith('/v1/runtime-profiles') ||
    (method === 'POST' && path.startsWith('/v1/connections/') && path.endsWith('/start')) ||
    (method === 'POST' && path.endsWith('/runtime'))
  )
    return AbortSignal.timeout(120_000);
}

export function clients(options?: { includeEvents?: boolean }) {
  const { HH_URL, HH_API_TOKEN } = process.env;
  if (!HH_URL?.trim() || !HH_API_TOKEN?.trim())
    throw new Error(
      (!HH_URL?.trim() ? 'HH_URL' : 'HH_API_TOKEN') +
        ' is required. Set HH_URL and HH_API_TOKEN in the client shell, then run hh status.\n' +
        'For a local single-account service, use the url and token fields in ' +
        '<dataRoot>/desktop-connection.json (default directory: .data). ' +
        'The default local account also stores its token in <dataRoot>/gateway-token.\n' +
        'For a remote service, use the address and account token from its administrator.',
    );
  const gateway = createGatewayClient({
    baseUrl: HH_URL,
    token: HH_API_TOKEN,
    ...(process.env.HH_AGENT_ID ? { agentId: process.env.HH_AGENT_ID } : {}),
  });
  const transport: ChatTransport = {
    request: (path, method = 'GET', body, options) =>
      gateway.request(method, path, body, options?.signal ?? hostDeadline(path, method)),
  };
  return {
    gateway,
    chat: createChatClient(transport, options),
    device: createDeviceClient(transport),
    ingestion: createIngestionClient(transport),
    memory: createMemoryClient(transport),
  };
}
