import type {
  ModelProviderEndpoint,
  ModelProviderPreset,
  ModelMetadata,
} from '@hi-harness/contracts';
import type { InstalledModelCatalog } from '@hi-harness/plugin-sdk';

const chat = (baseUrl: string): ModelProviderEndpoint => ({
  protocol: 'chat-completions',
  baseUrl,
});
const responses = (baseUrl: string): ModelProviderEndpoint => ({ protocol: 'responses', baseUrl });
const anthropic = (
  baseUrl: string,
  authHeader: 'authorization' | 'x-api-key' = 'x-api-key',
): ModelProviderEndpoint => ({ protocol: 'anthropic-messages', baseUrl, authHeader });
const preset = (
  id: string,
  name: string,
  ...endpoints: ModelProviderEndpoint[]
): ModelProviderPreset => ({ id, name, endpoints });

// Keep regions separate. A credential must never be redirected to a different region by protocol negotiation.
export const modelProviderPresets: readonly ModelProviderPreset[] = [
  preset(
    'openai',
    'OpenAI',
    responses('https://api.openai.com/v1'),
    chat('https://api.openai.com/v1'),
  ),
  preset('anthropic', 'Anthropic', anthropic('https://api.anthropic.com')),
  preset(
    'google',
    'Google Gemini',
    { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com' },
    chat('https://generativelanguage.googleapis.com/v1beta/openai'),
  ),
  preset(
    'xai',
    'xAI',
    responses('https://api.x.ai/v1'),
    chat('https://api.x.ai/v1'),
    anthropic('https://api.x.ai'),
  ),
  preset(
    'meta',
    'Meta Model API',
    responses('https://api.meta.ai/v1'),
    chat('https://api.meta.ai/v1'),
    anthropic('https://api.meta.ai'),
  ),
  preset(
    'mistral',
    'Mistral AI',
    responses('https://api.mistral.ai/v1'),
    chat('https://api.mistral.ai/v1'),
  ),
  preset(
    'groq',
    'Groq',
    responses('https://api.groq.com/openai/v1'),
    chat('https://api.groq.com/openai/v1'),
  ),
  preset(
    'together',
    'Together AI',
    responses('https://api.together.ai/v1'),
    chat('https://api.together.ai/v1'),
    anthropic('https://api.together.ai'),
  ),
  preset(
    'fireworks',
    'Fireworks AI',
    responses('https://api.fireworks.ai/inference/v1'),
    chat('https://api.fireworks.ai/inference/v1'),
    anthropic('https://api.fireworks.ai/inference'),
  ),
  preset(
    'baseten',
    'Baseten',
    responses('https://inference.baseten.co/v1'),
    chat('https://inference.baseten.co/v1'),
    anthropic('https://inference.baseten.co', 'authorization'),
  ),
  preset(
    'deepinfra',
    'DeepInfra',
    responses('https://api.deepinfra.com/v1/openai'),
    chat('https://api.deepinfra.com/v1/openai'),
    anthropic('https://api.deepinfra.com/anthropic'),
  ),
  preset(
    'ollama-cloud',
    'Ollama Cloud',
    responses('https://ollama.com/v1'),
    chat('https://ollama.com/v1'),
    anthropic('https://ollama.com', 'authorization'),
  ),
  preset(
    'deepseek',
    'DeepSeek',
    responses('https://api.deepseek.com'),
    chat('https://api.deepseek.com'),
    anthropic('https://api.deepseek.com/anthropic'),
  ),
  preset(
    'zhipu-glm',
    'Zhipu GLM / Z.AI (china)',
    responses('https://open.bigmodel.cn/api/v1'),
    chat('https://open.bigmodel.cn/api/paas/v4'),
    anthropic('https://open.bigmodel.cn/api/anthropic'),
  ),
  preset(
    'zhipu-glm-global',
    'Zhipu GLM / Z.AI (global)',
    responses('https://api.z.ai/api/v1'),
    chat('https://api.z.ai/api/paas/v4'),
    anthropic('https://api.z.ai/api/anthropic'),
  ),
  preset(
    'minimax',
    'MiniMax (china)',
    responses('https://api.minimax.cn/v1'),
    chat('https://api.minimax.cn/v1'),
    anthropic('https://api.minimax.cn/anthropic'),
  ),
  preset(
    'minimax-global',
    'MiniMax (global)',
    responses('https://api.minimax.io/v1'),
    chat('https://api.minimax.io/v1'),
    anthropic('https://api.minimax.io/anthropic'),
  ),
  preset(
    'moonshot',
    'Moonshot AI (Kimi) (global)',
    responses('https://api.moonshot.ai/v1'),
    chat('https://api.moonshot.ai/v1'),
    anthropic('https://api.moonshot.ai/anthropic'),
  ),
  preset(
    'moonshot-china',
    'Moonshot AI (Kimi) (china)',
    responses('https://api.moonshot.cn/v1'),
    chat('https://api.moonshot.cn/v1'),
    anthropic('https://api.moonshot.cn/anthropic'),
  ),
  preset(
    'alibaba-model-studio',
    'Alibaba Cloud Model Studio (Qwen) (beijing)',
    responses('https://dashscope.aliyuncs.com/compatible-mode/v1'),
    chat('https://dashscope.aliyuncs.com/compatible-mode/v1'),
    anthropic('https://dashscope.aliyuncs.com/apps/anthropic'),
  ),
  preset(
    'alibaba-model-studio-singapore',
    'Alibaba Cloud Model Studio (Qwen) (singapore)',
    responses('https://dashscope-intl.aliyuncs.com/compatible-mode/v1'),
    chat('https://dashscope-intl.aliyuncs.com/compatible-mode/v1'),
    anthropic('https://dashscope-intl.aliyuncs.com/apps/anthropic'),
  ),
  preset(
    'alibaba-model-studio-us-virginia',
    'Alibaba Cloud Model Studio (Qwen) (us-virginia)',
    responses('https://dashscope-us.aliyuncs.com/compatible-mode/v1'),
    chat('https://dashscope-us.aliyuncs.com/compatible-mode/v1'),
    anthropic('https://dashscope-us.aliyuncs.com/apps/anthropic'),
  ),
  preset(
    'volcengine-ark',
    'Volcengine Ark / BytePlus (china)',
    responses('https://ark.cn-beijing.volces.com/api/v3'),
    chat('https://ark.cn-beijing.volces.com/api/v3'),
    anthropic('https://ark.cn-beijing.volces.com/api/compatible'),
  ),
  preset(
    'volcengine-ark-global',
    'Volcengine Ark / BytePlus (global)',
    responses('https://ark.ap-southeast.bytepluses.com/api/v3'),
    chat('https://ark.ap-southeast.bytepluses.com/api/v3'),
    anthropic('https://ark.ap-southeast.bytepluses.com/api/compatible'),
  ),
  preset(
    'baidu-qianfan',
    'Baidu Qianfan (china)',
    responses('https://qianfan.baidubce.com/v2'),
    chat('https://qianfan.baidubce.com/v2'),
    anthropic('https://qianfan.baidubce.com/anthropic'),
  ),
  preset(
    'baidu-qianfan-global',
    'Baidu Qianfan (global)',
    responses('https://api.baiduqianfan.ai/v1'),
    chat('https://api.baiduqianfan.ai/v1'),
    anthropic('https://api.baiduqianfan.ai/anthropic'),
  ),
  preset(
    'stepfun',
    'StepFun (china)',
    responses('https://api.stepfun.com/v1'),
    chat('https://api.stepfun.com/v1'),
    anthropic('https://api.stepfun.com'),
  ),
  preset(
    'stepfun-global',
    'StepFun (global)',
    responses('https://api.stepfun.ai/v1'),
    chat('https://api.stepfun.ai/v1'),
    anthropic('https://api.stepfun.ai'),
  ),
  preset(
    'xiaomi-mimo',
    'Xiaomi MiMo',
    responses('https://api.xiaomimimo.com/v1'),
    chat('https://api.xiaomimimo.com/v1'),
    anthropic('https://api.xiaomimimo.com/anthropic'),
  ),
  preset(
    'alibaba-token-plan',
    'Alibaba Cloud Token Plan (beijing)',
    responses('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'),
    chat('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'),
    anthropic('https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic'),
  ),
  preset(
    'alibaba-token-plan-singapore',
    'Alibaba Cloud Token Plan (singapore)',
    responses('https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'),
    chat('https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'),
    anthropic('https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic'),
  ),
  preset(
    'volcengine-coding-plan',
    'Volcengine Ark Coding Plan (china)',
    responses('https://ark.cn-beijing.volces.com/api/coding/v3'),
    chat('https://ark.cn-beijing.volces.com/api/coding/v3'),
    anthropic('https://ark.cn-beijing.volces.com/api/coding'),
  ),
  preset(
    'volcengine-coding-plan-global',
    'Volcengine Ark Coding Plan (global)',
    responses('https://ark.ap-southeast.bytepluses.com/api/coding/v3'),
    chat('https://ark.ap-southeast.bytepluses.com/api/coding/v3'),
    anthropic('https://ark.ap-southeast.bytepluses.com/api/coding'),
  ),
  preset(
    'kimi-coding',
    'Kimi Code (china)',
    responses('https://api.kimi.com/coding/v1'),
    chat('https://api.kimi.com/coding/v1'),
    anthropic('https://api.kimi.com/coding'),
  ),
  preset(
    'kimi-coding-global',
    'Kimi Code (global)',
    responses('https://api.kimi.ai/coding/v1'),
    chat('https://api.kimi.ai/coding/v1'),
    anthropic('https://api.kimi.ai/coding'),
  ),
  preset(
    'baidu-qianfan-token-plan',
    'Baidu Qianfan Token Plan',
    responses('https://qianfan.baidubce.com/v2/tokenplan/personal'),
    chat('https://qianfan.baidubce.com/v2/tokenplan/personal'),
    anthropic('https://qianfan.baidubce.com/anthropic/tokenplan/personal'),
  ),
  preset(
    'stepfun-step-plan',
    'StepFun Step Plan (china)',
    responses('https://api.stepfun.com/step_plan/v1'),
    chat('https://api.stepfun.com/step_plan/v1'),
    anthropic('https://api.stepfun.com/step_plan'),
  ),
  preset(
    'stepfun-step-plan-global',
    'StepFun Step Plan (global)',
    responses('https://api.stepfun.ai/step_plan/v1'),
    chat('https://api.stepfun.ai/step_plan/v1'),
    anthropic('https://api.stepfun.ai/step_plan'),
  ),
  preset(
    'xiaomi-token-plan',
    'Xiaomi Token Plan (china)',
    responses('https://token-plan-cn.xiaomimimo.com/v1'),
    chat('https://token-plan-cn.xiaomimimo.com/v1'),
    anthropic('https://token-plan-cn.xiaomimimo.com/anthropic'),
  ),
  preset(
    'xiaomi-token-plan-singapore',
    'Xiaomi Token Plan (singapore)',
    responses('https://token-plan-sgp.xiaomimimo.com/v1'),
    chat('https://token-plan-sgp.xiaomimimo.com/v1'),
    anthropic('https://token-plan-sgp.xiaomimimo.com/anthropic'),
  ),
  preset(
    'xiaomi-token-plan-europe',
    'Xiaomi Token Plan (europe)',
    responses('https://token-plan-ams.xiaomimimo.com/v1'),
    chat('https://token-plan-ams.xiaomimimo.com/v1'),
    anthropic('https://token-plan-ams.xiaomimimo.com/anthropic'),
  ),
  preset(
    'openrouter',
    'OpenRouter',
    responses('https://openrouter.ai/api/v1'),
    chat('https://openrouter.ai/api/v1'),
    anthropic('https://openrouter.ai/api'),
  ),
  preset(
    'vercel-ai-gateway',
    'Vercel AI Gateway',
    responses('https://ai-gateway.vercel.sh/codex/v1'),
    chat('https://ai-gateway.vercel.sh/v1'),
    anthropic('https://ai-gateway.vercel.sh'),
  ),
  preset(
    'huggingface',
    'Hugging Face',
    responses('https://router.huggingface.co/v1'),
    chat('https://router.huggingface.co/v1'),
    anthropic('https://router.huggingface.co', 'authorization'),
  ),
  preset(
    'zhipu-coding-plan',
    'GLM Coding Plan (China)',
    responses('https://open.bigmodel.cn/api/v1'),
    chat('https://open.bigmodel.cn/api/coding/paas/v4'),
    anthropic('https://open.bigmodel.cn/api/anthropic'),
  ),
  preset(
    'zai-coding-plan',
    'Z.AI Coding Plan',
    responses('https://api.z.ai/api/v1'),
    chat('https://api.z.ai/api/coding/paas/v4'),
    anthropic('https://api.z.ai/api/anthropic'),
  ),
  preset(
    'minimax-coding-plan',
    'MiniMax Coding Plan (Global)',
    responses('https://api.minimax.io/v1'),
    chat('https://api.minimax.io/v1'),
    anthropic('https://api.minimax.io/anthropic'),
  ),
  preset(
    'minimax-coding-plan-china',
    'MiniMax Coding Plan (China)',
    responses('https://api.minimax.cn/v1'),
    chat('https://api.minimax.cn/v1'),
    anthropic('https://api.minimax.cn/anthropic'),
  ),
  preset(
    'alibaba-coding-plan',
    'Alibaba Coding Plan (China)',
    chat('https://coding.dashscope.aliyuncs.com/v1'),
    anthropic('https://coding.dashscope.aliyuncs.com/apps/anthropic'),
  ),
  preset(
    'alibaba-coding-plan-singapore',
    'Alibaba Coding Plan (Singapore)',
    chat('https://coding-intl.dashscope.aliyuncs.com/v1'),
    anthropic('https://coding-intl.dashscope.aliyuncs.com/apps/anthropic'),
  ),
  preset(
    'siliconflow',
    'SiliconFlow (China)',
    chat('https://api.siliconflow.cn/v1'),
    anthropic('https://api.siliconflow.cn', 'authorization'),
  ),
  preset(
    'siliconflow-global',
    'SiliconFlow (Global)',
    chat('https://api.siliconflow.com/v1'),
    anthropic('https://api.siliconflow.com', 'authorization'),
  ),
  preset(
    'ollama',
    'Ollama',
    responses('http://127.0.0.1:11434/v1'),
    chat('http://127.0.0.1:11434/v1'),
    anthropic('http://127.0.0.1:11434'),
  ),
  preset(
    'vllm',
    'vLLM',
    responses('http://127.0.0.1:8000/v1'),
    chat('http://127.0.0.1:8000/v1'),
    anthropic('http://127.0.0.1:8000'),
  ),
  preset(
    'lm-studio',
    'LM Studio',
    responses('http://127.0.0.1:1234/v1'),
    chat('http://127.0.0.1:1234/v1'),
    anthropic('http://127.0.0.1:1234'),
  ),
  preset('custom', 'Custom Provider'),
];

export function createModelCatalog(plugins: readonly InstalledModelCatalog[] = []) {
  const presets = new Map(modelProviderPresets.map((p) => [p.id, p]));
  const metadata = new Map<string, ModelMetadata>();
  for (const { pluginId, catalog } of plugins) {
    const owned = new Set<string>();
    for (const p of catalog.presets) {
      if (!p.id.startsWith(pluginId + ':') || presets.has(p.id))
        throw new Error('plugin_catalog_conflict');
      presets.set(p.id, p);
      owned.add(p.id);
    }
    for (const entry of catalog.models ?? []) {
      for (const id of [entry.model, ...(entry.aliases ?? [])]) {
        const key = JSON.stringify([entry.presetId, id]);
        if (!owned.has(entry.presetId) || metadata.has(key))
          throw new Error('plugin_catalog_conflict');
        metadata.set(key, entry.metadata);
      }
    }
  }
  return {
    presets,
    metadata: (presetId: string | undefined, model: string) =>
      metadata.get(JSON.stringify([presetId, model])),
  };
}
