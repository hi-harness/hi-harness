import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadInstalledPlugins, parseInstalledModelCatalog } from '@hi-harness/plugin-sdk';
import { modelEndpointSchema, modelMetadataSchema } from '@hi-harness/contracts';
import {
  createModelCatalog,
  modelProviderPresets,
} from '../../packages/runtime/dist/model-presets.js';
import {
  standardModelMetadata,
  standardModelCatalog,
} from '../../packages/runtime/dist/model-standard-catalog.js';

const endpoint = { protocol: 'responses', baseUrl: 'https://example.org/v1' };
const preset = { id: 'team:models', name: 'Team', endpoints: [endpoint] };
const catalog = {
  presets: [preset],
  models: [{ presetId: preset.id, model: 'gpt-4.1', metadata: { contextWindow: 100 } }],
};
test('trusted distribution reads a pure JSON catalog without a plugin module', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-models-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = join(root, 'catalog.json');
  await writeFile(
    filename,
    JSON.stringify({
      version: 1,
      plugins: [{ manifest: { id: 'team', kind: 'model-catalog' }, modelCatalog: catalog }],
    }),
  );
  const installed = await loadInstalledPlugins(filename, () => assert.fail(), { loadPets: false });
  const plugins = installed.modelCatalogs();
  const merged = createModelCatalog(plugins);
  assert.equal(merged.metadata('team:models', 'gpt-4.1').contextWindow, 100);
  assert.equal(merged.metadata('openai', 'gpt-4.1'), undefined);
  assert.throws(() => createModelCatalog([...plugins, ...plugins]), /plugin_catalog_conflict/);
});
test('catalog validation excludes conflicting identities, secrets, executable content and invalid URLs', () => {
  for (const bad of [
    { ...preset, id: 'openai' },
    { ...preset, id: 'other:models' },
    { ...preset, apiKey: 'forbidden' },
    ...[
      'file:///x',
      'https://user:pass@example.org',
      'https://example.org/?foo',
      'http://example.org/#hi',
    ].map((baseUrl) => ({ ...preset, endpoints: [{ ...endpoint, baseUrl }] })),
  ])
    assert.throws(() => parseInstalledModelCatalog('team', { presets: [bad] }));
  for (const fields of [
    { script: 'code' },
    { url: 'https://example.org' },
    { headers: {} },
    { secretRef: 'key' },
    { models: [{ ...catalog.models[0], presetId: 'openai' }] },
  ])
    assert.throws(() => parseInstalledModelCatalog('team', { ...catalog, ...fields }));
});
test('standard models need exact vendor and model or alias matches', () => {
  assert.equal(standardModelMetadata('openai', 'gpt-4.1-2025-04-14').contextWindow, 1047576);
  assert.equal(standardModelMetadata('other', 'gpt-4.1'), undefined);
  assert.equal(standardModelMetadata('openai', 'gpt-4.1-private'), undefined);
  assert.equal(new Set(modelProviderPresets.map((p) => p.id)).size, modelProviderPresets.length);
  for (const preset of modelProviderPresets) {
    assert.equal(
      new Set(preset.endpoints.map((e) => e.protocol)).size,
      preset.endpoints.length,
      `duplicate protocol in preset ${preset.id}`,
    );
    for (const endpoint of preset.endpoints) modelEndpointSchema.parse(endpoint);
  }
  const byId = new Map(modelProviderPresets.map((p) => [p.id, p]));
  for (const [id, protocols] of [
    ['deepseek', ['responses', 'chat-completions', 'anthropic-messages']],
    ['zhipu-glm', ['responses', 'chat-completions', 'anthropic-messages']],
    ['zhipu-coding-plan', ['responses', 'chat-completions', 'anthropic-messages']],
    ['minimax', ['responses', 'chat-completions', 'anthropic-messages']],
    ['minimax-coding-plan-china', ['responses', 'chat-completions', 'anthropic-messages']],
    ['moonshot', ['responses', 'chat-completions', 'anthropic-messages']],
    ['kimi-coding', ['responses', 'chat-completions', 'anthropic-messages']],
    ['alibaba-model-studio-singapore', ['responses', 'chat-completions', 'anthropic-messages']],
    ['alibaba-token-plan', ['responses', 'chat-completions', 'anthropic-messages']],
    ['alibaba-coding-plan-singapore', ['chat-completions', 'anthropic-messages']],
    ['volcengine-ark', ['responses', 'chat-completions', 'anthropic-messages']],
    ['volcengine-ark-global', ['responses', 'chat-completions', 'anthropic-messages']],
    ['baidu-qianfan', ['responses', 'chat-completions', 'anthropic-messages']],
    ['baidu-qianfan-token-plan', ['responses', 'chat-completions', 'anthropic-messages']],
    ['stepfun-step-plan', ['responses', 'chat-completions', 'anthropic-messages']],
    ['xiaomi-token-plan', ['responses', 'chat-completions', 'anthropic-messages']],
    ['together', ['responses', 'chat-completions', 'anthropic-messages']],
    ['fireworks', ['responses', 'chat-completions', 'anthropic-messages']],
    ['deepinfra', ['responses', 'chat-completions', 'anthropic-messages']],
    ['huggingface', ['responses', 'chat-completions', 'anthropic-messages']],
    ['siliconflow', ['chat-completions', 'anthropic-messages']],
    ['siliconflow-global', ['chat-completions', 'anthropic-messages']],
    ['ollama', ['responses', 'chat-completions', 'anthropic-messages']],
    ['vllm', ['responses', 'chat-completions', 'anthropic-messages']],
    ['lm-studio', ['responses', 'chat-completions', 'anthropic-messages']],
  ])
    assert.deepEqual(
      byId.get(id)?.endpoints.map((e) => e.protocol),
      protocols,
      id,
    );
  for (const id of [
    'deepseek',
    'zhipu-glm',
    'minimax',
    'moonshot',
    'alibaba-model-studio',
    'volcengine-ark',
    'openrouter',
    'fireworks',
    'deepinfra',
  ])
    assert.equal(
      byId.get(id)?.endpoints.find((e) => e.protocol === 'anthropic-messages')?.authHeader,
      'x-api-key',
      `${id} anthropic authHeader`,
    );
  for (const id of ['baseten', 'huggingface', 'siliconflow', 'siliconflow-global', 'ollama-cloud'])
    assert.equal(
      byId.get(id)?.endpoints.find((e) => e.protocol === 'anthropic-messages')?.authHeader,
      'authorization',
      `${id} bearer anthropic authHeader`,
    );
  for (const entry of standardModelCatalog) modelMetadataSchema.parse(entry.metadata);
});
