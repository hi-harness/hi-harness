import { randomUUID } from 'node:crypto';
import { createPrivateFile, removePrivateFile } from '@hh/fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ApplicationError, type JsonValue } from '@hh/contracts';
import type { PluginDefinition } from '@hh/plugin-sdk';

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
const promptSchema = z.strictObject({ prompt: z.string().trim().min(1).max(32000) });
const invalid = (message: string) => new ApplicationError('invalid_request', message);

async function readPng(response: Response) {
  const limit = 32 * 1024 * 1024;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const reader = response.body?.getReader();
  if (!reader) throw new Error('empty_image');
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > limit) {
      await reader.cancel();
      throw new Error('image_too_large');
    }
    chunks.push(value);
  }
  const result = z
    .object({ data: z.array(z.object({ b64_json: z.string().min(1) })).nonempty() })
    .parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  const image = Buffer.from(result.data[0]!.b64_json, 'base64');
  if (image.length > 16 * 1024 * 1024) throw new Error('image_too_large');
  if (!image.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    throw new Error('invalid_png');
  return image;
}

export const imagePlugin: PluginDefinition = {
  manifest: {
    id: 'openai-images',
    kind: 'extension',
    version: '1.0.0',
    contractVersion: 1,
    implementation: 'implemented',
    name: 'OpenAI 生图',
    description: '使用独立配置的 OpenAI Images 兼容服务生成图片。',
    localization: {
      defaultLocale: 'zh-CN',
      translations: {
        en: {
          name: 'OpenAI Images',
          description: 'Generate images with a separately configured OpenAI Images endpoint.',
        },
      },
    },
    capabilities: [
      'http:register',
      'storage:read',
      'storage:write',
      'secrets:manage',
      'tools:register',
    ],
  },
  async create(api) {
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
        if (!parsed.success) throw invalid('Invalid image model settings');
        const { apiKey, expectedRevision, ...config } = parsed.data;
        const previous = await read();
        if ((previous?.revision ?? null) !== expectedRevision)
          throw new ApplicationError('conflict', 'Image model settings changed');
        if (
          previous?.secretRef &&
          apiKey === undefined &&
          new URL(config.baseUrl).origin !== new URL(previous.baseUrl).origin
        )
          throw invalid('Re-enter the API key for the new service');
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
    api.tools.register(
      {
        name: 'generate_image',
        description:
          'Generate a PNG image from a text prompt with the configured image model. Use the returned absolute path with request_output (content.type=artifacts, artifact type=image) to deliver the image to the user.',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Visual description of the requested image' },
          },
          required: ['prompt'],
          additionalProperties: false,
        },
      },
      async (call): Promise<JsonValue> => {
        const root = call.origin?.artifactRoot;
        if (!root) throw invalid('A managed workspace is required');
        const parsed = promptSchema.safeParse(call.input);
        if (!parsed.success) throw invalid('Invalid image prompt');
        const config = await read();
        if (!config?.enabled) throw invalid('Configure the image model in Settings');
        const key = config.secretRef ? await api.secrets.read(config.secretRef) : null;
        if (config.secretRef && !key)
          throw new ApplicationError('unavailable', 'Image model key unavailable');
        let image;
        try {
          const response = await fetch(config.baseUrl.replace(/\/+$/, '') + '/images/generations', {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.any([api.signal, AbortSignal.timeout(180000)]),
            headers: {
              'content-type': 'application/json',
              ...(key ? { authorization: 'Bearer ' + key } : {}),
            },
            body: JSON.stringify({
              model: config.model,
              prompt: parsed.data.prompt,
              n: 1,
              ...(/^dall-e-/i.test(config.model) ? { response_format: 'b64_json' } : {}),
            }),
          });
          if (!response.ok) {
            await response.body?.cancel();
            throw new ApplicationError(
              'unavailable',
              'Image provider returned HTTP ' + response.status,
            );
          }
          image = await readPng(response);
        } catch (error) {
          if (error instanceof ApplicationError) throw error;
          throw new ApplicationError('unavailable', 'Image provider did not return a PNG image');
        }
        const path = join(root, 'image-' + randomUUID() + '.png');
        const file = await createPrivateFile(path);
        try {
          try {
            await file.writeFile(image);
          } finally {
            await file.close();
          }
        } catch (error) {
          await removePrivateFile(path);
          throw error;
        }
        return { path };
      },
      async () => Boolean((await read())?.enabled),
    );
  },
};
