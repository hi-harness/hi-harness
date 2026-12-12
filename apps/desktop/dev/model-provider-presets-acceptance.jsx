import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { client } from '../src/renderer/host/chat-client';
import { initializeLanguage, t } from '../src/renderer/i18n/locale';
import { RuntimeConversationModels } from '../src/renderer/pages/models/model-settings';
import { DesktopToastLayer } from '../src/renderer/ui/result-toast';

const model = 'fixture/model';
const key = 'fixture-key';
const openRouterUrl = 'https://openrouter.ai/api/v1';
const deepSeekUrl = 'https://api.deepseek.com';
const catalog = ['fixture/another-model', model];
const message = (name) => t('settings.modelSettings.' + name);
const dialog = () =>
  [...document.querySelectorAll('dialog[open]')].find(
    (element) => element.querySelector('h2')?.textContent === message('addModel'),
  );
const select = (label) => dialog().querySelector(`[role="combobox"][aria-label="${label}"]`);
const keyInput = () => dialog().querySelector('input[type="password"]');
const submit = () => dialog().querySelector('button[type="submit"]');
const link = () => dialog().querySelector('.settings-key-link')?.getAttribute('href');
const button = (label) =>
  [...document.querySelectorAll('button')].find((element) => element.textContent.trim() === label);

function expect(actual, expected, context) {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(
      `${context}. Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
}

async function click(element) {
  if (!element) throw new Error('Expected an interactive element');
  await act(async () => element.click());
}

async function fill(input, value) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function options(label) {
  await click(select(label));
  return [...dialog().querySelectorAll('[role="listbox"] [role="option"]')];
}

async function choose(label, expected) {
  await click((await options(label)).find((option) => option.textContent === expected));
}

async function verify(language, kind) {
  window.__hhDesktopLanguage = language;
  localStorage.setItem('hh.desktop.language', language);
  initializeLanguage();
  expect(document.documentElement.lang, language, 'Desktop language');
  const root = createRoot(document.querySelector('#root'));
  const discoveries = [];
  const saves = [];
  let discoveryError;
  client.modelConfigurations = async () => [];
  client.discoverGptModels = async (input) => {
    discoveries.push(input);
    if (discoveryError) throw new Error(discoveryError);
    return catalog;
  };
  client.saveModelConfiguration = async ({ baseUrl, protocol, model, name, apiKey }) => {
    saves.push({ baseUrl, protocol, model, name, apiKey });
  };
  const providerLabel = message('provider');
  const regionLabel = message('regionOrSite');
  const custom = message('customCompatibleService');
  const alibaba = message('providerAlibabaModelStudio');
  const startAdd = () => click(button(message('addModel')));
  const verifyModels = async (baseUrl) => {
    expect(submit().textContent, message('verifyKeyAndGetModels'), 'Discovery button');
    expect(submit().disabled, false, 'Discovery available');
    await click(submit());
    expect(discoveries.at(-1), { baseUrl, apiKey: key }, 'Discovery payload');
  };
  const save = async (baseUrl, protocol) => {
    await choose(message('modelId'), model);
    expect(submit().textContent, message('saveModel'), 'Save button');
    expect(submit().disabled, false, 'Save available');
    const count = saves.length;
    await click(submit());
    expect(saves.length, count + 1, 'One save request');
    expect(saves.at(-1), { baseUrl, protocol, model, name: model, apiKey: key }, 'Save payload');
    expect(Boolean(dialog()), false, 'Saved dialog closes');
  };

  try {
    await act(async () =>
      root.render(
        <>
          <RuntimeConversationModels
            title="Fixture"
            kind={kind}
            onModelsChanged={() => {}}
            label="Fixture model"
            value=""
            options={[]}
            placeholder=""
            disabled={false}
            busy={false}
            error=""
            nextRunNote=""
            onSave={async () => true}
          />
          <DesktopToastLayer />
        </>,
      ),
    );
    await click(button(message('customModels') + t('settings.models.manage')));
    await startAdd();
    expect(link(), 'https://platform.openai.com/api-keys', 'Initial OpenAI key link');
    await fill(keyInput(), key);
    const providers = await options(providerLabel);
    const expectedProviders = [
      'OpenAI',
      'xAI',
      'Meta Model API',
      'Mistral AI',
      'Groq',
      'Together AI',
      'Fireworks AI',
      'Baseten',
      'DeepInfra',
      'Ollama Cloud',
      'DeepSeek',
      message('providerZhipuGlm'),
      'MiniMax',
      'Moonshot AI (Kimi)',
      alibaba,
      message('providerVolcengineArk'),
      message('providerBaiduQianfan'),
      message('providerStepfun'),
      message('providerXiaomiMimo'),
      message('providerAlibabaTokenPlan'),
      message('providerVolcengineCodingPlan'),
      'Kimi Code',
      message('providerBaiduQianfanTokenPlan'),
      message('providerStepfunPlan'),
      message('providerXiaomiTokenPlan'),
      'OpenRouter',
      'Vercel AI Gateway',
      'Hugging Face',
    ];
    expect(
      providers.map((option) => option.textContent),
      [...expectedProviders, custom],
      `Provider options for ${kind}`,
    );
    expect(
      [...providers[0].parentElement.children].map((child) => child.getAttribute('role')),
      providers.map(() => 'option'),
      'The provider picker renders a flat list of options',
    );
    const lastOption = providers.at(-1);
    const arrow = async (from, key) => {
      await act(async () => {
        from.focus();
        from.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    const lastProvider = providers.at(-2);
    await arrow(lastProvider, 'ArrowDown');
    expect(document.activeElement === lastOption, true, 'ArrowDown focuses Custom');
    await arrow(lastOption, 'ArrowUp');
    expect(document.activeElement === lastProvider, true, 'ArrowUp focuses the last preset');
    await click(providers.find((option) => option.textContent === 'OpenRouter'));
    expect(link(), 'https://openrouter.ai/keys', 'OpenRouter key link');
    expect(keyInput().value, '', 'Switching providers clears the key');
    expect(select(message('protocol')), null, 'Preset protocol picker is hidden');
    await fill(keyInput(), key);
    await verifyModels(openRouterUrl);
    await save(openRouterUrl, 'responses');

    const singleSiteProviders = [
      ['DeepSeek', deepSeekUrl],
      ['Vercel AI Gateway', 'https://ai-gateway.vercel.sh/codex/v1'],
    ];
    for (const [provider, baseUrl] of singleSiteProviders) {
      await startAdd();
      await choose(providerLabel, provider);
      await fill(keyInput(), key);
      await verifyModels(baseUrl);
      await save(baseUrl, 'responses');
    }

    const multiSiteProviders = [
      [
        message('providerZhipuGlm'),
        [
          'endpointZhipuChina',
          'https://open.bigmodel.cn/api/v1',
          'https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys',
        ],
        ['endpointZaiGlobal', 'https://api.z.ai/api/v1', 'https://z.ai/manage-apikey/apikey-list'],
      ],
      [
        message('providerBaiduQianfan'),
        [
          'endpointQianfanChina',
          'https://qianfan.baidubce.com/v2',
          'https://console.bce.baidu.com/iam/#/iam/apikey/list',
        ],
        [
          'endpointQianfanGlobal',
          'https://api.baiduqianfan.ai/v1',
          'https://console.bce.baidu.com/iam/#/iam/apikey/list',
        ],
      ],
      [
        message('providerAlibabaTokenPlan'),
        [
          'endpointBeijing',
          'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          'https://bailian.console.aliyun.com/?tab=model#/api-key',
        ],
        [
          'endpointSingapore',
          'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
          'https://modelstudio.console.alibabacloud.com/model/settings/api-key',
        ],
      ],
      [
        message('providerVolcengineCodingPlan'),
        [
          'endpointVolcengineChina',
          'https://ark.cn-beijing.volces.com/api/coding/v3',
          'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
        ],
        [
          'endpointByteplusGlobal',
          'https://ark.ap-southeast.bytepluses.com/api/coding/v3',
          'https://console.byteplus.com/ark/region:ark+ap-southeast-1/apiKey',
        ],
      ],
      [
        'Kimi Code',
        [
          'endpointKimiCodeChina',
          'https://api.kimi.com/coding/v1',
          'https://www.kimi.com/code/console',
        ],
        [
          'endpointKimiCodeGlobal',
          'https://api.kimi.ai/coding/v1',
          'https://www.kimi.com/code/console',
        ],
      ],
    ];
    for (const [
      provider,
      [firstSite, firstUrl, firstKeyLink],
      [secondSite, secondUrl, secondKeyLink],
    ] of multiSiteProviders) {
      await startAdd();
      await choose(providerLabel, provider);
      expect(select(regionLabel).textContent, message(firstSite), `Default site for ${provider}`);
      expect(link(), firstKeyLink, `Default site key link for ${provider}`);
      await fill(keyInput(), key);
      await verifyModels(firstUrl);
      await save(firstUrl, 'responses');

      await startAdd();
      await choose(providerLabel, provider);
      await fill(keyInput(), key);
      await verifyModels(firstUrl);
      await choose(message('modelId'), model);
      await choose(regionLabel, message(secondSite));
      expect(link(), secondKeyLink, `Alternate site key link for ${provider}`);
      expect(keyInput().value, key, `Changing ${provider} site preserves the key`);
      expect(
        select(message('modelId')),
        null,
        `Changing ${provider} site clears the selected model`,
      );
      await verifyModels(secondUrl);
      await save(secondUrl, 'responses');
    }

    await startAdd();
    await choose(providerLabel, 'Moonshot AI (Kimi)');
    expect(link(), 'https://platform.kimi.com/console/api-keys', 'Global Moonshot key link');
    const sites = await options(regionLabel);
    expect(
      sites.map((option) => option.textContent),
      [message('endpointGlobal'), message('endpointChina')],
      'Moonshot sites',
    );
    expect(
      [...sites[0].parentElement.children].every(
        (child) => child.getAttribute('role') === 'option',
      ),
      true,
      'The Moonshot site picker renders only options',
    );
    await click(sites[1]);
    expect(link(), 'https://platform.kimi.com/console/api-keys', 'China Moonshot key link');
    await choose(providerLabel, alibaba);
    expect(
      select(regionLabel).textContent,
      message('endpointBeijing'),
      'Default Alibaba Cloud region',
    );
    expect(link(), 'https://bailian.console.aliyun.com/?tab=model#/api-key', 'Beijing key link');
    const hint = document.getElementById(select(regionLabel).getAttribute('aria-describedby'));
    expect(hint?.textContent, message('endpointKeyRegionHint'), 'Alibaba Cloud regional key hint');
    const workspace = () =>
      dialog().querySelector(`input[placeholder="${message('workspaceIdPlaceholder')}"]`);
    await fill(keyInput(), key);
    await verifyModels('https://dashscope.aliyuncs.com/compatible-mode/v1');
    await choose(message('modelId'), model);
    await choose(regionLabel, message('endpointSingapore'));
    expect(
      link(),
      'https://modelstudio.console.alibabacloud.com/model/settings/api-key',
      'Singapore key link',
    );
    expect(keyInput().value, key, 'Changing region preserves the key');
    expect(select(message('modelId')), null, 'Changing region clears a selected model');
    await verifyModels('https://dashscope-intl.aliyuncs.com/compatible-mode/v1');
    await fill(workspace(), '-invalid');
    expect(keyInput().value, key, 'Changing workspace preserves the key');
    expect(select(message('modelId')), null, 'Changing workspace clears discovered models');
    expect(submit().disabled, true, 'An invalid workspace disables discovery');
    const error = document.getElementById(workspace().getAttribute('aria-describedby'));
    expect(error?.textContent, message('invalidWorkspaceId'), 'Workspace validation message');
    const count = discoveries.length;
    await click(submit());
    expect(discoveries.length, count, 'An invalid workspace cannot request discovery');
    await fill(workspace(), 'my-workspace');
    expect(workspace().hasAttribute('aria-invalid'), false, 'Valid workspace removes the error');
    const workspaceUrl = 'https://my-workspace.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1';
    await verifyModels(workspaceUrl);
    await save(workspaceUrl, 'responses');
    if (kind !== 'pi') return;

    await startAdd();
    await choose(providerLabel, custom);
    expect(link(), undefined, 'Custom compatible service has no built-in key link');
    const customUrl = 'https://provider.example/v1';
    await fill(dialog().querySelector('input[type="url"]'), customUrl);
    await choose(message('protocol'), 'chat-completions');
    await fill(keyInput(), key);
    for (const [code, errorKey] of [
      ['invalid_request', 'gptKeyRejected'],
      ['unavailable', 'gptDiscoveryFailed'],
    ]) {
      discoveryError = code;
      await click(submit());
      const toast = dialog().querySelector(
        '[data-slot="toast"]:not([data-exiting]) [data-slot="toast-title"]',
      );
      expect(toast?.textContent, message(errorKey), `Discovery error for ${code}`);
    }
    discoveryError = undefined;
    await verifyModels(customUrl);
    await save(customUrl, 'chat-completions');
  } finally {
    await act(async () => root.unmount());
  }
}

window.IS_REACT_ACT_ENVIRONMENT = true;
try {
  const verified = [];
  for (const language of ['zh-CN', 'en']) {
    for (const kind of ['codex', 'pi']) {
      await verify(language, kind);
      verified.push(`${language}/${kind}`);
    }
  }
  document.documentElement.dataset.verification = verified.join(' ');
} catch (error) {
  document.body.textContent = error.stack ?? String(error);
  throw error;
}
