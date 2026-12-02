import { z } from 'zod';
import { ChannelError, type Event, type JsonValue } from '@hh/contracts';
import type { ChannelWorkerContext } from '@hh/plugin-sdk';
import { createGmailClient } from './client.js';
import type { GmailChannelOptions, GoogleEndpoints } from './api.js';
import { GoogleHttpError } from './http.js';
import { gmailMessageEvent } from './message.js';

const historyId = z.string().regex(/^\d+$/);
const profileSchema = z.object({ emailAddress: z.string().min(1), historyId });
export const checkpointSchema = z.object({
  emailAddress: z.string(),
  historyId,
  resyncedAt: z.string().optional(),
});
const reference = z.object({ id: z.string().min(1) });
const pageSchema = z.object({
  messages: z.array(reference).optional(),
  nextPageToken: z.string().optional(),
});
const historySchema = z.object({
  history: z
    .array(z.object({ messagesAdded: z.array(z.object({ message: reference })).optional() }))
    .optional(),
  nextPageToken: z.string().optional(),
  historyId,
});
export type GmailCollectionInput = Pick<GmailChannelOptions, 'initialAfter' | 'labelId'> & {
  endpoints: GoogleEndpoints;
};
export type GmailCollectionCommit =
  | { event: Event }
  | { checkpoint: JsonValue }
  | { account: string };

export async function collectGmail(input: GmailCollectionInput, run: ChannelWorkerContext) {
  const { endpoints, ...settings } = input;
  const checkpoint = await run.request('checkpoint');
  const options: GmailChannelOptions = {
    ...settings,
    accessToken: async (forceRefresh, requiredScopes) =>
      (await run.request('accessToken', { forceRefresh, requiredScopes })) as string,
  };
  const start = Date.parse(options.initialAfter);
  const client = createGmailClient(options, endpoints, run.signal);
  async function get(path: string, query: Record<string, string> = {}) {
    run.signal.throwIfAborted();
    const phase = path.split('/')[0];
    run.progress(`request.${phase}`);
    const result = await client.get(path, query);
    run.signal.throwIfAborted();
    run.progress(`response.${phase}`);
    return result;
  }
  async function publish(id: string, account: string) {
    let message: unknown;
    try {
      message = await get(`messages/${encodeURIComponent(id)}`, { format: 'full' });
    } catch (error) {
      if (error instanceof GoogleHttpError && error.status === 404) return;
      throw error;
    }
    const labels = z.object({ labelIds: z.array(z.string()).optional() }).safeParse(message);
    if (!labels.success) throw new ChannelError('unavailable');
    if (!labels.data.labelIds?.includes(options.labelId)) return;
    const event = await gmailMessageEvent(message, account, (attachmentId) =>
      get(`messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}`),
    );
    await run.commit({ event });
  }
  async function fullSync(resync: boolean) {
    const profile = profileSchema.parse(await get('profile'));
    await run.commit({ account: profile.emailAddress });
    let pageToken: string | undefined;
    do {
      const page = pageSchema.parse(
        await get('messages', {
          labelIds: options.labelId,
          q: `after:${Math.floor(start / 1000)}`,
          maxResults: '100',
          ...(pageToken ? { pageToken } : {}),
        }),
      );
      for (const message of page.messages ?? []) await publish(message.id, profile.emailAddress);
      pageToken = page.nextPageToken;
    } while (pageToken);
    // Capture the watermark BEFORE listing. A message arriving during the snapshot is caught by the next history scan.
    await run.commit({
      checkpoint: {
        ...profile,
        ...(resync ? { resyncedAt: new Date().toISOString() } : {}),
      },
    });
  }
  if (checkpoint === null) {
    await fullSync(false);
    return;
  }
  const saved = checkpointSchema.parse(checkpoint);
  // Reauthorization to another account must not reuse the previous account's history watermark.
  const profile = profileSchema.parse(await get('profile'));
  await run.commit({ account: profile.emailAddress });
  if (profile.emailAddress !== saved.emailAddress) {
    await fullSync(true);
    return;
  }
  let pageToken: string | undefined,
    watermark = saved.historyId;
  const seen = new Set<string>();
  try {
    do {
      const page = historySchema.parse(
        await get('history', {
          startHistoryId: saved.historyId,
          historyTypes: 'messageAdded',
          labelId: options.labelId,
          maxResults: '100',
          ...(pageToken ? { pageToken } : {}),
        }),
      );
      for (const entry of page.history ?? [])
        for (const { message } of entry.messagesAdded ?? []) {
          if (!seen.has(message.id)) {
            await publish(message.id, saved.emailAddress);
            seen.add(message.id);
          }
        }
      watermark = page.historyId;
      pageToken = page.nextPageToken;
    } while (pageToken);
  } catch (error) {
    if (error instanceof GoogleHttpError && error.status === 404) {
      await fullSync(true);
      return;
    }
    throw error;
  }
  await run.commit({
    checkpoint: {
      emailAddress: saved.emailAddress,
      historyId: watermark,
      ...(saved.resyncedAt ? { resyncedAt: saved.resyncedAt } : {}),
    },
  });
}
