import assert from 'node:assert/strict';
import test from 'node:test';
import { customCatalog, customModels, nativeModelRef } from '@hh/harness-adapter';

const model = {
  id: 'research',
  provider: 'hh-team',
  protocol: 'responses',
  baseUrl: 'https://models.example.invalid/v1',
  apiKey: 'fixture-key',
};

test('the public catalog omits credentials and defaults to the model ID for display', () => {
  const [entry] = customCatalog(customModels([model]));
  assert.deepEqual(entry, {
    id: 'research',
    provider: 'hh-team',
    name: 'research',
    source: 'custom',
  });
  assert.equal(nativeModelRef(entry), 'hh-team/research');
});

test('custom providers cannot collide with each other or claim a native provider', () => {
  assert.throws(() => customModels([model, { ...model, id: 'another' }]), /Duplicate/);
  assert.throws(() => customModels([{ ...model, provider: 'openai' }]));
});

test('provider endpoints must keep embedded credentials out of the URL', () => {
  for (const baseUrl of [
    'https://user:pass@example.invalid/v1',
    'https://example.invalid/v1?token=secret',
  ])
    assert.throws(() => customModels([{ ...model, baseUrl }]));
});
