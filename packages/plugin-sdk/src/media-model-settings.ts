import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ApplicationError } from '@hh/contracts';
import type { PluginHostContext } from './api.js';

const settings = z.strictObject({
  enabled: z.boolean(),
  model: z.string().trim().min(1).max(256),
  baseUrl: z.url().refine((value) => {
    const url = new URL(value);
    return (
      ['https:', 'http:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  }),
});
const stored = settings.extend({ secretRef: z.uuid().optional() });
const update = settings.extend({
  expectedRevision: z.number().int().positive().nullable(),
  apiKey: z
    .string()
    .trim()
    .regex(/^[!-~]+$/)
    .max(16384)
    .nullable()
    .optional(),
});
export function registerMediaModelSettings(api: PluginHostContext) {
  const recordId = () => api.request.principalId;
  async function read() {
    const row = await api.storage.get(recordId());
    return row && { ...stored.parse(row.value), revision: row.revision };
  }
  function view(row: NonNullable<Awaited<ReturnType<typeof read>>>) {
    const { secretRef, ...config } = row;
    return { ...config, hasApiKey: Boolean(secretRef) };
  }
  api.http.register({
    method: 'GET',
    path: '/settings',
    async handle() {
      const row = await read();
      return { body: row ? view(row) : null };
    },
  });
  api.http.register({
    method: 'POST',
    path: '/settings',
    async handle({ body }) {
      const parsed = update.safeParse(body);
      if (!parsed.success) throw new ApplicationError('invalid_request', 'Invalid model settings');
      const { apiKey, expectedRevision, ...config } = parsed.data;
      const previous = await read();
      if ((previous?.revision ?? null) !== expectedRevision)
        throw new ApplicationError('conflict', 'Model settings changed');
      if (
        previous?.secretRef &&
        apiKey === undefined &&
        new URL(config.baseUrl).origin !== new URL(previous.baseUrl).origin
      )
        throw new ApplicationError('invalid_request', 'Re-enter the API key for the new service');
      const fresh = apiKey ? randomUUID() : undefined;
      const secretRef = fresh ?? (apiKey === undefined ? previous?.secretRef : undefined);
      const value = { ...config, ...(secretRef ? { secretRef } : {}) };
      if (fresh && apiKey) await api.secrets.write(fresh, apiKey);
      let row;
      try {
        row = await api.storage.put({ id: recordId(), expectedRevision, value });
      } catch (error) {
        if (fresh) await api.secrets.delete(fresh);
        throw error;
      }
      if (previous?.secretRef && previous.secretRef !== secretRef)
        await api.secrets.delete(previous.secretRef);
      return { body: view({ ...value, revision: row.revision }) };
    },
  });
  return {
    available: async () => Boolean((await read())?.enabled),
    async connection() {
      const row = await read();
      if (!row?.enabled) throw new ApplicationError('unavailable', 'Enable this model in Settings');
      const key = row.secretRef ? await api.secrets.read(row.secretRef) : null;
      if (row.secretRef && !key) throw new ApplicationError('unavailable', 'Model key unavailable');
      const headers: Record<string, string> = {};
      if (key) headers.authorization = 'Bearer ' + key;
      return { model: row.model, baseUrl: row.baseUrl.replace(/\/+$/, ''), headers };
    },
  };
}
