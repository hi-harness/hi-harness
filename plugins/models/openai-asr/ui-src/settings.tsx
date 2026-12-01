import { mediaModelForm } from '@hh/plugin-sdk/browser';
export const mount = mediaModelForm({
  model: 'gpt-4o-mini-transcribe',
  zh: ['语音转写模型', '在会话中添加录音，让助手转写成文字。'],
  en: ['Speech transcription model', 'Attach an audio file in chat and ask for a transcript.'],
});
