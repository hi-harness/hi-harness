import assert from 'node:assert/strict';
import test from 'node:test';
import type { RuntimeModel } from '@hi-harness/contracts';
import { canUseModelSelection, currentModelChoice } from './model-catalog.js';

const providerModel = (provider: string, name = provider): RuntimeModel => ({
  id: 'shared-model',
  provider,
  name,
  source: 'native',
});

test('current model choices compare provider identity as well as model ID', () => {
  const providerA = providerModel('provider-a', 'Shared A');
  const providerB = providerModel('provider-b', 'Shared B');
  assert.equal(
    currentModelChoice([providerA, providerB], { id: 'shared-model', provider: 'provider-a' }),
    providerA,
  );
  assert.equal(
    currentModelChoice([providerB], { id: 'shared-model', provider: 'provider-a' }),
    undefined,
  );
});

test('a missing loaded model requires an explicit selection unless a run is active', () => {
  const current = { id: 'shared-model', provider: 'provider-a' };
  const listed = providerModel('provider-a');
  assert.equal(
    canUseModelSelection({
      active: false,
      kind: 'qwen-code',
      current,
      listed: undefined,
      modelCount: 1,
    }),
    false,
  );
  assert.equal(
    canUseModelSelection({ active: false, kind: 'qwen-code', current, listed, modelCount: 1 }),
    true,
  );
  assert.equal(
    canUseModelSelection({
      active: false,
      kind: 'qwen-code',
      current,
      listed: undefined,
      modelCount: 0,
    }),
    true,
  );
  assert.equal(
    canUseModelSelection({
      active: true,
      kind: 'qwen-code',
      current,
      listed: undefined,
      modelCount: 1,
    }),
    true,
  );
});

test('configured model efforts have separate choices and keep the original favorite', async () => {
  const { modelBaseKey, modelKey, runtimeModelChoices } = await import('./model-catalog.js');
  const configurationId = '170f35ac-c669-4ad6-81d5-6ba4bb66f87a';
  const model = {
    id: 'm',
    name: 'M',
    configurationId,
    source: 'custom' as const,
    reasoningEfforts: ['low', 'high'],
    defaultReasoningEffort: 'low',
  };
  const choices = runtimeModelChoices([model]);
  assert.equal(modelKey(model), configurationId);
  assert.equal(modelBaseKey(choices[1]!), configurationId);
  assert.notEqual(modelKey(choices[0]!), modelKey(choices[1]!));
  assert.equal(
    currentModelChoice(choices, { ...model, reasoningEffort: 'high' })?.reasoningEffort,
    'high',
  );
  assert.equal(currentModelChoice(choices, model)?.reasoningEffort, 'low');
});

test('setup keeps the native default even with a Luna entry and excludes native-only conflicts', async () => {
  const { setupDefault, allowedForProfile } = await import('./model-catalog.js');
  const native = { ...providerModel('cli'), isDefault: true };
  const external = {
    id: 'luna',
    name: 'Luna',
    source: 'custom' as const,
    configurationId: 'saved',
    isDefault: true,
  };
  assert.equal(setupDefault([external, native]), native);
  assert.equal(
    allowedForProfile(external, {
      profileId: 'pi',
      kind: 'pi',
      hostId: 'h',
      availability: 'ready',
      externalProviderMode: 'native-only',
    }),
    false,
  );
});

test('a missing external selection cannot run when the catalog is empty', () => {
  assert.equal(
    canUseModelSelection({
      active: false,
      kind: 'pi',
      current: { id: 'outside', configurationId: 'saved' },
      modelCount: 0,
    }),
    false,
  );
});
