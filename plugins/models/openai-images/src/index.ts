import { randomUUID } from 'node:crypto';
import { createPrivateFile, removePrivateFile } from '@hh/fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ApplicationError, type JsonValue } from '@hh/contracts';
import {
  readMediaResponse,
  registerMediaModelSettings,
  type PluginDefinition,
} from '@hh/plugin-sdk';

const promptSchema = z.strictObject({ prompt: z.string().trim().min(1).max(32000) });
const invalid = (message: string) => new ApplicationError('invalid_request', message);

async function readPng(response: Response) {
  const bytes = await readMediaResponse(response, 32 * 1024 * 1024);
  const result = z
    .object({ data: z.array(z.object({ b64_json: z.string().min(1) })).nonempty() })
    .parse(JSON.parse(bytes.toString('utf8')));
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
    const settings = registerMediaModelSettings(
      api,
      /^(?:gpt-image(?:-|$)|chatgpt-image(?:-|$)|dall-e(?:-|$))/i,
    );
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
        const config = await settings.connection();
        let image;
        try {
          const response = await fetch(config.baseUrl + '/images/generations', {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.any([api.signal, AbortSignal.timeout(180000)]),
            headers: {
              'content-type': 'application/json',
              ...config.headers,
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
      settings.available,
    );
  },
};
