import { mediaModelForm } from '@hh/plugin-sdk/browser';
export const mount = mediaModelForm({
  model: 'gpt-4o-mini-tts',
  zh: ['朗读模型', '让助手朗读指定文字，在会话产物中播放音频。'],
  en: [
    'Text-to-speech model',
    'Ask the assistant to read text aloud and play the audio in the conversation.',
  ],
});
