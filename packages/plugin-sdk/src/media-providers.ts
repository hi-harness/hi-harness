export type MediaKind = 'image' | 'asr' | 'tts';

const services = [
  { name: 'OpenAI', url: 'https://api.openai.com/v1', kinds: ['image', 'asr', 'tts'] },
  {
    name: '阿里云百炼 · Bailian',
    url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    kinds: ['image'],
  },
  {
    name: 'Google Gemini',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    kinds: ['image'],
  },
  { name: 'OpenRouter', url: 'https://openrouter.ai/api/v1', kinds: ['image'] },
  { name: 'xAI', url: 'https://api.x.ai/v1', kinds: ['image'] },
  {
    name: '硅基流动 · SiliconFlow',
    url: 'https://api.siliconflow.cn/v1',
    kinds: ['image', 'asr', 'tts'],
  },
  {
    name: '火山方舟 · Volcengine',
    url: 'https://ark.cn-beijing.volces.com/api/v3',
    kinds: ['image'],
  },
  { name: '智谱 · Zhipu', url: 'https://open.bigmodel.cn/api/paas/v4', kinds: ['image'] },
  { name: 'Groq', url: 'https://api.groq.com/openai/v1', kinds: ['asr'] },
];
export function mediaServices(kind: MediaKind) {
  return services.filter((service) => service.kinds.includes(kind));
}
