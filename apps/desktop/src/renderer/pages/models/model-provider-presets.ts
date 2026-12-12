import type { RuntimeModelProtocol } from '@hh/contracts';
import type { MessageKey } from '../../i18n/locale-messages.js';

export interface ModelProviderEndpoint {
  readonly id: string;
  readonly labelKey: MessageKey;
  readonly baseUrl: string;
  readonly apiKeyUrl?: string;
  readonly workspaceUrlTemplate?: string;
}

export interface ModelProviderPreset {
  readonly id: string;
  readonly label: string;
  readonly labelKey?: MessageKey;
  readonly protocols: readonly RuntimeModelProtocol[];
  readonly baseUrl?: string;
  readonly endpoints?: readonly ModelProviderEndpoint[];
  readonly apiKeyUrl?: string;
}

const alibabaChinaApiKeyUrl = 'https://bailian.console.aliyun.com/?tab=model#/api-key';
const alibabaInternationalApiKeyUrl =
  'https://modelstudio.console.alibabacloud.com/model/settings/api-key';

export const MODEL_PROVIDER_PRESETS: readonly ModelProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    protocols: ['responses'],
    baseUrl: 'https://api.openai.com/v1',
    apiKeyUrl: 'https://platform.openai.com/api-keys',
  },
  {
    id: 'xai',
    label: 'xAI',
    protocols: ['responses'],
    baseUrl: 'https://api.x.ai/v1',
    apiKeyUrl: 'https://console.x.ai/',
  },
  {
    id: 'meta',
    label: 'Meta Model API',
    protocols: ['responses'],
    baseUrl: 'https://api.meta.ai/v1',
    apiKeyUrl: 'https://dev.meta.ai/',
  },
  {
    id: 'mistral',
    label: 'Mistral AI',
    protocols: ['responses'],
    baseUrl: 'https://api.mistral.ai/v1',
    apiKeyUrl: 'https://console.mistral.ai/api-keys',
  },
  {
    id: 'groq',
    label: 'Groq',
    protocols: ['responses'],
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyUrl: 'https://console.groq.com/keys',
  },
  {
    id: 'together',
    label: 'Together AI',
    protocols: ['responses'],
    baseUrl: 'https://api.together.ai/v1',
    apiKeyUrl: 'https://api.together.ai/settings/api-keys',
  },
  {
    id: 'fireworks',
    label: 'Fireworks AI',
    protocols: ['responses'],
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    apiKeyUrl: 'https://fireworks.ai/account/api-keys',
  },
  {
    id: 'baseten',
    label: 'Baseten',
    protocols: ['responses'],
    baseUrl: 'https://inference.baseten.co/v1',
    apiKeyUrl: 'https://app.baseten.co/settings/api_keys',
  },
  {
    id: 'deepinfra',
    label: 'DeepInfra',
    protocols: ['responses'],
    baseUrl: 'https://api.deepinfra.com/v1/openai',
    apiKeyUrl: 'https://deepinfra.com/dash/api_keys',
  },
  {
    id: 'ollama-cloud',
    label: 'Ollama Cloud',
    protocols: ['responses'],
    baseUrl: 'https://ollama.com/v1',
    apiKeyUrl: 'https://ollama.com/settings/keys',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    protocols: ['responses'],
    baseUrl: 'https://api.deepseek.com',
    apiKeyUrl: 'https://platform.deepseek.com/api_keys',
  },
  {
    id: 'zhipu-glm',
    label: 'Zhipu GLM / Z.AI (incl. Coding Plan)',
    labelKey: 'settings.modelSettings.providerZhipuGlm',
    protocols: ['responses'],
    endpoints: [
      {
        id: 'china',
        labelKey: 'settings.modelSettings.endpointZhipuChina',
        baseUrl: 'https://open.bigmodel.cn/api/v1',
        apiKeyUrl: 'https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys',
      },
      {
        id: 'global',
        labelKey: 'settings.modelSettings.endpointZaiGlobal',
        baseUrl: 'https://api.z.ai/api/v1',
        apiKeyUrl: 'https://z.ai/manage-apikey/apikey-list',
      },
    ],
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    protocols: ['responses'],
    endpoints: [
      {
        id: 'china',
        labelKey: 'settings.modelSettings.endpointMinimaxChina',
        baseUrl: 'https://api.minimax.cn/v1',
        apiKeyUrl: 'https://platform.minimax.cn/user-center/basic-information/interface-key',
      },
      {
        id: 'global',
        labelKey: 'settings.modelSettings.endpointMinimaxGlobal',
        baseUrl: 'https://api.minimax.io/v1',
        apiKeyUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key',
      },
    ],
  },
  {
    id: 'moonshot',
    label: 'Moonshot AI (Kimi)',
    protocols: ['responses'],
    apiKeyUrl: 'https://platform.kimi.com/console/api-keys',
    endpoints: [
      {
        id: 'global',
        labelKey: 'settings.modelSettings.endpointGlobal',
        baseUrl: 'https://api.moonshot.ai/v1',
      },
      {
        id: 'china',
        labelKey: 'settings.modelSettings.endpointChina',
        baseUrl: 'https://api.moonshot.cn/v1',
      },
    ],
  },
  {
    id: 'alibaba-model-studio',
    label: 'Alibaba Cloud Model Studio (Qwen)',
    labelKey: 'settings.modelSettings.providerAlibabaModelStudio',
    protocols: ['responses'],
    endpoints: [
      {
        id: 'beijing',
        labelKey: 'settings.modelSettings.endpointBeijing',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKeyUrl: alibabaChinaApiKeyUrl,
        workspaceUrlTemplate: 'https://{workspace}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      },
      {
        id: 'singapore',
        labelKey: 'settings.modelSettings.endpointSingapore',
        baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        apiKeyUrl: alibabaInternationalApiKeyUrl,
        workspaceUrlTemplate:
          'https://{workspace}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
      },
      {
        id: 'us-virginia',
        labelKey: 'settings.modelSettings.endpointUsVirginia',
        baseUrl: 'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
        apiKeyUrl: alibabaInternationalApiKeyUrl,
        workspaceUrlTemplate: 'https://{workspace}.us-east-1.maas.aliyuncs.com/compatible-mode/v1',
      },
    ],
  },
  {
    id: 'volcengine-ark',
    label: 'Volcengine Ark / BytePlus',
    labelKey: 'settings.modelSettings.providerVolcengineArk',
    protocols: ['responses'],
    endpoints: [
      {
        id: 'china',
        labelKey: 'settings.modelSettings.endpointVolcengineChina',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        apiKeyUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
      },
      {
        id: 'global',
        labelKey: 'settings.modelSettings.endpointByteplusGlobal',
        baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3',
        apiKeyUrl: 'https://console.byteplus.com/ark/region:ark+ap-southeast-1/apiKey',
      },
    ],
  },
  {
    id: 'baidu-qianfan',
    label: 'Baidu Qianfan',
    labelKey: 'settings.modelSettings.providerBaiduQianfan',
    protocols: ['responses'],
    apiKeyUrl: 'https://console.bce.baidu.com/iam/#/iam/apikey/list',
    endpoints: [
      {
        id: 'china',
        labelKey: 'settings.modelSettings.endpointQianfanChina',
        baseUrl: 'https://qianfan.baidubce.com/v2',
      },
      {
        id: 'global',
        labelKey: 'settings.modelSettings.endpointQianfanGlobal',
        baseUrl: 'https://api.baiduqianfan.ai/v1',
      },
    ],
  },
  {
    id: 'stepfun',
    label: 'StepFun',
    labelKey: 'settings.modelSettings.providerStepfun',
    protocols: ['responses'],
    endpoints: [
      {
        id: 'china',
        labelKey: 'settings.modelSettings.endpointStepfunChina',
        baseUrl: 'https://api.stepfun.com/v1',
        apiKeyUrl: 'https://platform.stepfun.com/interface-key',
      },
      {
        id: 'global',
        labelKey: 'settings.modelSettings.endpointStepfunGlobal',
        baseUrl: 'https://api.stepfun.ai/v1',
        apiKeyUrl: 'https://platform.stepfun.ai/interface-key',
      },
    ],
  },
  {
    id: 'xiaomi-mimo',
    label: 'Xiaomi MiMo',
    labelKey: 'settings.modelSettings.providerXiaomiMimo',
    protocols: ['responses'],
    baseUrl: 'https://api.xiaomimimo.com/v1',
    apiKeyUrl: 'https://platform.xiaomimimo.com/#/console/api-keys',
  },
  {
    id: 'alibaba-token-plan',
    label: 'Alibaba Cloud Token Plan',
    labelKey: 'settings.modelSettings.providerAlibabaTokenPlan',
    protocols: ['responses'],
    endpoints: [
      {
        id: 'beijing',
        labelKey: 'settings.modelSettings.endpointBeijing',
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        apiKeyUrl: alibabaChinaApiKeyUrl,
      },
      {
        id: 'singapore',
        labelKey: 'settings.modelSettings.endpointSingapore',
        baseUrl: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
        apiKeyUrl: alibabaInternationalApiKeyUrl,
      },
    ],
  },
  {
    id: 'volcengine-coding-plan',
    label: 'Volcengine Ark Coding Plan',
    labelKey: 'settings.modelSettings.providerVolcengineCodingPlan',
    protocols: ['responses'],
    endpoints: [
      {
        id: 'china',
        labelKey: 'settings.modelSettings.endpointVolcengineChina',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
        apiKeyUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
      },
      {
        id: 'global',
        labelKey: 'settings.modelSettings.endpointByteplusGlobal',
        baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/coding/v3',
        apiKeyUrl: 'https://console.byteplus.com/ark/region:ark+ap-southeast-1/apiKey',
      },
    ],
  },
  {
    id: 'kimi-coding',
    label: 'Kimi Code',
    protocols: ['responses'],
    apiKeyUrl: 'https://www.kimi.com/code/console',
    endpoints: [
      {
        id: 'china',
        labelKey: 'settings.modelSettings.endpointKimiCodeChina',
        baseUrl: 'https://api.kimi.com/coding/v1',
      },
      {
        id: 'global',
        labelKey: 'settings.modelSettings.endpointKimiCodeGlobal',
        baseUrl: 'https://api.kimi.ai/coding/v1',
      },
    ],
  },
  {
    id: 'baidu-qianfan-token-plan',
    label: 'Baidu Qianfan Token Plan',
    labelKey: 'settings.modelSettings.providerBaiduQianfanTokenPlan',
    protocols: ['responses'],
    baseUrl: 'https://qianfan.baidubce.com/v2/tokenplan/personal',
    apiKeyUrl: 'https://console.bce.baidu.com/qianfan/ais/console/applicationConsole/application',
  },
  {
    id: 'stepfun-step-plan',
    label: 'StepFun Step Plan',
    labelKey: 'settings.modelSettings.providerStepfunPlan',
    protocols: ['responses'],
    endpoints: [
      {
        id: 'china',
        labelKey: 'settings.modelSettings.endpointStepfunChina',
        baseUrl: 'https://api.stepfun.com/step_plan/v1',
        apiKeyUrl: 'https://platform.stepfun.com/interface-key',
      },
      {
        id: 'global',
        labelKey: 'settings.modelSettings.endpointStepfunGlobal',
        baseUrl: 'https://api.stepfun.ai/step_plan/v1',
        apiKeyUrl: 'https://platform.stepfun.ai/interface-key',
      },
    ],
  },
  {
    id: 'xiaomi-token-plan',
    label: 'Xiaomi Token Plan',
    labelKey: 'settings.modelSettings.providerXiaomiTokenPlan',
    protocols: ['responses'],
    apiKeyUrl: 'https://platform.xiaomimimo.com/#/console/api-keys',
    endpoints: [
      {
        id: 'china',
        labelKey: 'settings.modelSettings.endpointChinaRegion',
        baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
      },
      {
        id: 'singapore',
        labelKey: 'settings.modelSettings.endpointSingapore',
        baseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1',
      },
      {
        id: 'europe',
        labelKey: 'settings.modelSettings.endpointEuropeRegion',
        baseUrl: 'https://token-plan-ams.xiaomimimo.com/v1',
      },
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    protocols: ['responses'],
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyUrl: 'https://openrouter.ai/keys',
  },
  {
    id: 'vercel-ai-gateway',
    label: 'Vercel AI Gateway',
    protocols: ['responses'],
    baseUrl: 'https://ai-gateway.vercel.sh/codex/v1',
    apiKeyUrl: 'https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai%2Fapi-keys',
  },
  {
    id: 'huggingface',
    label: 'Hugging Face',
    protocols: ['responses'],
    baseUrl: 'https://router.huggingface.co/v1',
    apiKeyUrl: 'https://huggingface.co/settings/tokens',
  },
];

export function presetsForProtocols(protocols: readonly RuntimeModelProtocol[]) {
  return MODEL_PROVIDER_PRESETS.filter((preset) => defaultProtocolForPreset(preset, protocols));
}

export function defaultProtocolForPreset(
  preset: ModelProviderPreset,
  protocols: readonly RuntimeModelProtocol[],
) {
  return preset.protocols.find((protocol) => protocols.includes(protocol));
}

function presetEndpoint(preset: ModelProviderPreset, endpointId?: string) {
  return endpointId === undefined
    ? preset.endpoints?.[0]
    : preset.endpoints?.find((endpoint) => endpoint.id === endpointId);
}

export function isValidWorkspaceId(workspaceId: string) {
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(workspaceId);
}

export function resolvePresetBaseUrl(
  preset: ModelProviderPreset,
  endpointId?: string,
  workspaceId = '',
) {
  const endpoint = presetEndpoint(preset, endpointId);
  if (endpoint?.workspaceUrlTemplate && workspaceId) {
    return isValidWorkspaceId(workspaceId)
      ? endpoint.workspaceUrlTemplate.replace('{workspace}', workspaceId)
      : undefined;
  }
  return endpoint?.baseUrl ?? preset.baseUrl;
}

export function resolvePresetApiKeyUrl(preset: ModelProviderPreset, endpointId?: string) {
  return presetEndpoint(preset, endpointId)?.apiKeyUrl ?? preset.apiKeyUrl;
}
