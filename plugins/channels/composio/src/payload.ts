import type { Composio } from '@composio/core';
import { z } from 'zod';
import { isRecord } from './realtime-protocol.js';

// Discard other tenants' traffic before handing it to the asynchronous SDK parser.
// The normalized identity is checked independently after parsing.
export function triggerIdentity(raw: unknown) {
  if (!isRecord(raw)) return;
  const { metadata, data } = raw;
  if (isRecord(metadata) && typeof metadata.trigger_id === 'string')
    return {
      id: metadata.trigger_id,
      userId: metadata.user_id,
      account: metadata.connected_account_id,
    };
  if (isRecord(data) && typeof data.trigger_nano_id === 'string')
    return { id: data.trigger_nano_id, userId: data.user_id, account: data.connection_nano_id };
  if (typeof raw.trigger_id === 'string')
    return { id: raw.trigger_id, userId: '', account: raw.connection_id };
  if (isRecord(metadata) && isRecord(metadata.connection))
    return {
      id: metadata.nanoId,
      userId: metadata.connection.clientUniqueUserId,
      account: metadata.connection.connectedAccountNanoId,
    };
  if (
    typeof raw.type === 'string' &&
    raw.type.startsWith('composio.') &&
    typeof raw.id === 'string'
  )
    return { id: raw.id, userId: '', account: '' };
}

const legacyTrigger = z.object({
  appName: z.string(),
  metadata: z.object({
    nanoId: z.string(),
    triggerName: z.string(),
    connection: z.object({
      clientUniqueUserId: z.string(),
      connectedAccountNanoId: z.string(),
    }),
  }),
  payload: z.unknown().refine((value) => value !== undefined),
});

export async function normalizeTriggerPayload(sdk: Pick<Composio, 'triggers'>, raw: unknown) {
  try {
    const { payload: message } = await sdk.triggers.parse({ body: raw, headers: {} });
    return {
      id: message.id,
      triggerSlug: message.triggerSlug,
      userId: message.userId,
      connectedAccountId: message.metadata.connectedAccount.id,
      payload: message.payload,
    };
  } catch {
    const result = legacyTrigger.safeParse(raw);
    if (!result.success) return null;
    const { metadata, payload } = result.data;
    return {
      id: metadata.nanoId,
      triggerSlug: metadata.triggerName,
      userId: metadata.connection.clientUniqueUserId,
      connectedAccountId: metadata.connection.connectedAccountNanoId,
      payload,
    };
  }
}
