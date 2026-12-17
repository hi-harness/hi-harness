import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultProtocolForPreset,
  isValidWorkspaceId,
  MODEL_PROVIDER_PRESETS,
  presetsForProtocols,
  resolvePresetApiKeyUrl,
  resolvePresetBaseUrl,
} from './model-provider-presets.js';

function provider(id: string) {
  const preset = MODEL_PROVIDER_PRESETS.find((preset) => preset.id === id);
  assert.ok(preset);
  return preset;
}

const providerIds = [
  'openai',
  'xai',
  'meta',
  'mistral',
  'groq',
  'together',
  'fireworks',
  'baseten',
  'deepinfra',
  'ollama-cloud',
  'deepseek',
  'zhipu-glm',
  'minimax',
  'moonshot',
  'alibaba-model-studio',
  'volcengine-ark',
  'baidu-qianfan',
  'stepfun',
  'xiaomi-mimo',
  'alibaba-token-plan',
  'volcengine-coding-plan',
  'kimi-coding',
  'baidu-qianfan-token-plan',
  'stepfun-step-plan',
  'xiaomi-token-plan',
  'openrouter',
  'vercel-ai-gateway',
  'huggingface',
];

test('the catalog contains 28 Responses-only provider presets in display order', () => {
  assert.deepEqual(
    MODEL_PROVIDER_PRESETS.map(({ id }) => id),
    providerIds,
  );
  for (const preset of MODEL_PROVIDER_PRESETS) {
    assert.deepEqual(preset.protocols, ['responses'], preset.id);
  }
});

test('Codex and Pi offer the same presets with Responses as the default protocol', () => {
  for (const protocols of [['responses'], ['responses', 'chat-completions']] as const) {
    const presets = presetsForProtocols(protocols);
    assert.deepEqual(
      presets.map(({ id }) => id),
      providerIds,
    );
    for (const preset of presets) {
      assert.equal(defaultProtocolForPreset(preset, protocols), 'responses', preset.id);
    }
  }
  assert.deepEqual(presetsForProtocols(['chat-completions']), []);
});

test('Alibaba Cloud URLs resolve for every region and validate workspace host labels', () => {
  const alibaba = provider('alibaba-model-studio');
  for (const [endpoint, sharedHost, workspaceRegion] of [
    ['beijing', 'dashscope.aliyuncs.com', 'cn-beijing'],
    ['singapore', 'dashscope-intl.aliyuncs.com', 'ap-southeast-1'],
    ['us-virginia', 'dashscope-us.aliyuncs.com', 'us-east-1'],
  ] as const) {
    assert.equal(
      resolvePresetBaseUrl(alibaba, endpoint, ''),
      `https://${sharedHost}/compatible-mode/v1`,
    );
    assert.equal(
      resolvePresetBaseUrl(alibaba, endpoint, 'llm-123'),
      `https://llm-123.${workspaceRegion}.maas.aliyuncs.com/compatible-mode/v1`,
    );
  }
  assert.equal(resolvePresetBaseUrl(alibaba), 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.ok(isValidWorkspaceId('a'));
  assert.ok(isValidWorkspaceId('1'));
  for (const invalid of [
    '-llm',
    'llm-',
    'LLM',
    'llm_123',
    'llm/123',
    'llm.example',
    ' llm',
    'llm\n',
  ]) {
    assert.equal(isValidWorkspaceId(invalid), false);
    assert.equal(resolvePresetBaseUrl(alibaba, 'beijing', invalid), undefined);
  }
});

test('single-site providers resolve their base URLs and API key links', () => {
  const endpoints = {
    openai: ['https://api.openai.com/v1', 'https://platform.openai.com/api-keys'],
    xai: ['https://api.x.ai/v1', 'https://console.x.ai/'],
    meta: ['https://api.meta.ai/v1', 'https://dev.meta.ai/'],
    mistral: ['https://api.mistral.ai/v1', 'https://console.mistral.ai/api-keys'],
    groq: ['https://api.groq.com/openai/v1', 'https://console.groq.com/keys'],
    together: ['https://api.together.ai/v1', 'https://api.together.ai/settings/api-keys'],
    fireworks: ['https://api.fireworks.ai/inference/v1', 'https://fireworks.ai/account/api-keys'],
    baseten: ['https://inference.baseten.co/v1', 'https://app.baseten.co/settings/api_keys'],
    deepinfra: ['https://api.deepinfra.com/v1/openai', 'https://deepinfra.com/dash/api_keys'],
    'ollama-cloud': ['https://ollama.com/v1', 'https://ollama.com/settings/keys'],
    deepseek: ['https://api.deepseek.com', 'https://platform.deepseek.com/api_keys'],
    'xiaomi-mimo': [
      'https://api.xiaomimimo.com/v1',
      'https://platform.xiaomimimo.com/#/console/api-keys',
    ],
    'baidu-qianfan-token-plan': [
      'https://qianfan.baidubce.com/v2/tokenplan/personal',
      'https://console.bce.baidu.com/qianfan/ais/console/applicationConsole/application',
    ],
    openrouter: ['https://openrouter.ai/api/v1', 'https://openrouter.ai/keys'],
    'vercel-ai-gateway': [
      'https://ai-gateway.vercel.sh/codex/v1',
      'https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai%2Fapi-keys',
    ],
    huggingface: ['https://router.huggingface.co/v1', 'https://huggingface.co/settings/tokens'],
  };
  for (const [id, [baseUrl, link]] of Object.entries(endpoints)) {
    const preset = provider(id);
    assert.equal(resolvePresetBaseUrl(preset), baseUrl, id);
    assert.equal(resolvePresetApiKeyUrl(preset), link, id);
  }
});

test('multi-site providers resolve the default site and each endpoint and key link', () => {
  const endpoints = {
    'zhipu-glm': [
      [
        'china',
        'https://open.bigmodel.cn/api/v1',
        'https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys',
      ],
      ['global', 'https://api.z.ai/api/v1', 'https://z.ai/manage-apikey/apikey-list'],
    ],
    minimax: [
      [
        'china',
        'https://api.minimax.cn/v1',
        'https://platform.minimax.cn/user-center/basic-information/interface-key',
      ],
      [
        'global',
        'https://api.minimax.io/v1',
        'https://platform.minimax.io/user-center/basic-information/interface-key',
      ],
    ],
    moonshot: [
      ['global', 'https://api.moonshot.ai/v1', 'https://platform.kimi.com/console/api-keys'],
      ['china', 'https://api.moonshot.cn/v1', 'https://platform.kimi.com/console/api-keys'],
    ],
    'alibaba-model-studio': [
      [
        'beijing',
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
        'https://bailian.console.aliyun.com/?tab=model#/api-key',
      ],
      [
        'singapore',
        'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        'https://modelstudio.console.alibabacloud.com/model/settings/api-key',
      ],
      [
        'us-virginia',
        'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
        'https://modelstudio.console.alibabacloud.com/model/settings/api-key',
      ],
    ],
    'volcengine-ark': [
      [
        'china',
        'https://ark.cn-beijing.volces.com/api/v3',
        'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
      ],
      [
        'global',
        'https://ark.ap-southeast.bytepluses.com/api/v3',
        'https://console.byteplus.com/ark/region:ark+ap-southeast-1/apiKey',
      ],
    ],
    'baidu-qianfan': [
      [
        'china',
        'https://qianfan.baidubce.com/v2',
        'https://console.bce.baidu.com/iam/#/iam/apikey/list',
      ],
      [
        'global',
        'https://api.baiduqianfan.ai/v1',
        'https://console.bce.baidu.com/iam/#/iam/apikey/list',
      ],
    ],
    stepfun: [
      ['china', 'https://api.stepfun.com/v1', 'https://platform.stepfun.com/interface-key'],
      ['global', 'https://api.stepfun.ai/v1', 'https://platform.stepfun.ai/interface-key'],
    ],
    'alibaba-token-plan': [
      [
        'beijing',
        'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        'https://bailian.console.aliyun.com/?tab=model#/api-key',
      ],
      [
        'singapore',
        'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
        'https://modelstudio.console.alibabacloud.com/model/settings/api-key',
      ],
    ],
    'volcengine-coding-plan': [
      [
        'china',
        'https://ark.cn-beijing.volces.com/api/coding/v3',
        'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
      ],
      [
        'global',
        'https://ark.ap-southeast.bytepluses.com/api/coding/v3',
        'https://console.byteplus.com/ark/region:ark+ap-southeast-1/apiKey',
      ],
    ],
    'kimi-coding': [
      ['china', 'https://api.kimi.com/coding/v1', 'https://www.kimi.com/code/console'],
      ['global', 'https://api.kimi.ai/coding/v1', 'https://www.kimi.com/code/console'],
    ],
    'stepfun-step-plan': [
      [
        'china',
        'https://api.stepfun.com/step_plan/v1',
        'https://platform.stepfun.com/interface-key',
      ],
      [
        'global',
        'https://api.stepfun.ai/step_plan/v1',
        'https://platform.stepfun.ai/interface-key',
      ],
    ],
    'xiaomi-token-plan': [
      [
        'china',
        'https://token-plan-cn.xiaomimimo.com/v1',
        'https://platform.xiaomimimo.com/#/console/api-keys',
      ],
      [
        'singapore',
        'https://token-plan-sgp.xiaomimimo.com/v1',
        'https://platform.xiaomimimo.com/#/console/api-keys',
      ],
      [
        'europe',
        'https://token-plan-ams.xiaomimimo.com/v1',
        'https://platform.xiaomimimo.com/#/console/api-keys',
      ],
    ],
  } as const;
  for (const [id, sites] of Object.entries(endpoints)) {
    const preset = provider(id);
    assert.deepEqual(
      preset.endpoints?.map((site) => site.id),
      sites.map(([site]) => site),
      id,
    );
    assert.equal(resolvePresetBaseUrl(preset), sites[0][1], id);
    assert.equal(resolvePresetBaseUrl(preset, 'unknown'), undefined, id);
    assert.equal(resolvePresetApiKeyUrl(preset), sites[0][2], id);
    for (const [site, url, link] of sites) {
      assert.equal(resolvePresetBaseUrl(preset, site), url, `${id} / ${site}`);
      assert.equal(resolvePresetApiKeyUrl(preset, site), link, `${id} / ${site}`);
    }
  }
});

test('provider IDs and base URLs are unique and base URLs have no trailing slash', () => {
  const ids = new Set<string>();
  const urls = new Set<string>();
  for (const preset of MODEL_PROVIDER_PRESETS) {
    assert.equal(ids.has(preset.id), false, preset.id);
    ids.add(preset.id);
    const urlsForPreset = preset.endpoints
      ? preset.endpoints.flatMap(({ baseUrl, workspaceUrlTemplate }) =>
          workspaceUrlTemplate ? [baseUrl, workspaceUrlTemplate] : [baseUrl],
        )
      : [preset.baseUrl];
    for (const url of urlsForPreset) {
      assert.ok(url, preset.id);
      assert.equal(url.endsWith('/'), false, url);
      assert.equal(urls.has(url), false, url);
      urls.add(url);
    }
  }
});
