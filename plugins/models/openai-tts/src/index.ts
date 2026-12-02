import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { ApplicationError } from '@hh/contracts';
import { createPrivateFile, removePrivateFile } from '@hh/fs';
import {
  readMediaResponse,
  registerMediaModelSettings,
  type PluginDefinition,
} from '@hh/plugin-sdk';

const input = z.strictObject({
  text: z.string().trim().min(1).max(4096),
  voice: z.string().trim().min(1).max(100).optional(),
});
async function readWave(response: Response) {
  const bytes = await readMediaResponse(response, 16 * 1024 * 1024);
  if (
    bytes.length <= 44 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WAVE'
  )
    throw new ApplicationError('unavailable', 'Speech service did not return WAV audio');
  return bytes;
}
export const audioPlugin: PluginDefinition = {
  manifest: {
    id: 'openai-tts',
    kind: 'extension',
    version: '1.0.0',
    contractVersion: 1,
    implementation: 'implemented',
    name: 'OpenAI 朗读',
    description: '将指定文字朗读成可播放的音频。',
    localization: {
      defaultLocale: 'zh-CN',
      translations: {
        en: {
          name: 'OpenAI text to speech',
          description: 'Read text aloud as a playable audio artifact.',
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
      /(?:^tts(?:-|$)|^gpt-.*-tts(?:-|$)|CosyVoice2)/i,
      'tts',
    );
    api.tools.register(
      {
        name: 'read_aloud',
        description:
          'Read text aloud using the configured speech model. Pass the text verbatim (up to 4096 characters) and optionally a provider voice ID. Deliver the returned WAV path with request_output (artifacts, type=audio).',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', maxLength: 4096 }, voice: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
      },
      async (call) => {
        const parsed = input.safeParse(call.input);
        const root = call.origin?.artifactRoot;
        if (!parsed.success || !root)
          throw new ApplicationError(
            'invalid_request',
            'A managed workspace and text of 1–4096 characters are required',
          );
        const config = await settings.connection();
        const response = await fetch(config.baseUrl + '/audio/speech', {
          method: 'POST',
          headers: { ...config.headers, 'content-type': 'application/json' },
          redirect: 'error',
          signal: AbortSignal.any([api.signal, AbortSignal.timeout(180000)]),
          body: JSON.stringify({
            model: config.model,
            input: parsed.data.text,
            voice:
              parsed.data.voice ??
              (new URL(config.baseUrl).hostname === 'api.siliconflow.cn'
                ? config.model + ':alex'
                : 'alloy'),
            response_format: 'wav',
          }),
        }).catch(() => {
          throw new ApplicationError('unavailable', 'Speech service unreachable');
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new ApplicationError(
            'unavailable',
            'Speech service returned HTTP ' + response.status,
          );
        }
        const bytes = await readWave(response);
        const path = join(root, 'speech-' + randomUUID() + '.wav');
        const file = await createPrivateFile(path);
        try {
          try {
            await file.writeFile(bytes);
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
