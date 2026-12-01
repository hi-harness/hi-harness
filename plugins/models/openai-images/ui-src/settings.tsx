import { mediaModelForm } from '@hh/plugin-sdk/browser';
export const mount = mediaModelForm({
  model: 'gpt-image-1',
  zh: ['生图模型', '对话通过此模型生成图片。支持 OpenAI Images 兼容服务。'],
  en: [
    'Image generation model',
    'Generate images in chat using an OpenAI Images compatible service.',
  ],
});
