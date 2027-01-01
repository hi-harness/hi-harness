import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProtocolModelCatalog, resolveModelMetadata } from '@hi-harness/contracts';
import { customModels } from '../../packages/harness-adapter/dist/index.js';
import ts from 'typescript';

test('standalone adapter and contracts expose identical protocol unions', () => {
  function union(path, name) {
    const source = ts.createSourceFile(path, ts.sys.readFile(path), ts.ScriptTarget.Latest);
    return source.statements
      .find((s) => ts.isTypeAliasDeclaration(s) && s.name.text === name)
      .type.types.map((t) => t.literal.text)
      .sort();
  }
  const protocols = union('packages/contracts/dist/model.d.ts', 'RuntimeModelProtocol');
  assert.deepEqual(
    protocols,
    union('packages/harness-adapter/dist/api.d.ts', 'CustomModelProtocol'),
  );
  for (const protocol of protocols) {
    const model = { protocol, id: 'model', provider: 'hh-team', baseUrl: 'https://example.org' };
    customModels([{ ...model, maxInputTokens: 42, capabilities: { reasoning: false } }]);
    for (const bad of [
      { maxInputTokens: -1 },
      { capabilities: { imageInput: 0 } },
      { reasoningEfforts: ['bad value'] },
    ])
      assert.throws(() => customModels([{ ...model, ...bad }]));
  }
});
test('metadata resolves per flag, preserves empty arrays and checks the effective default', () => {
  const resolved = resolveModelMetadata({
    userOverride: { capabilities: { imageInput: false }, reasoningEfforts: ['low'] },
    providerDefault: { contextWindow: 123, defaultReasoningEffort: 'high' },
    liveCatalog: {
      contextWindow: 456,
      maxInputTokens: 120,
      capabilities: { imageInput: true, reasoning: true },
    },
    presetCatalog: { maxOutputTokens: 10 },
    builtinCatalog: { defaultReasoningEffort: 'low' },
  });
  assert.equal(resolved.contextWindow, 123);
  assert.equal(resolved.sources.maxInputTokens, 'live-catalog');
  assert.equal(resolved.sources.maxOutputTokens, 'preset-catalog');
  assert.equal(resolved.sources.defaultReasoningEffort, 'builtin-catalog');
  assert.deepEqual(resolved.capabilities, { imageInput: false, reasoning: true });
  assert.equal(resolved.sources.capabilities.toolCalling, 'unknown');
  assert.equal(
    resolveModelMetadata({
      userOverride: { reasoningEfforts: [] },
      liveCatalog: { reasoningEfforts: ['low'], defaultReasoningEffort: 'low' },
    }).defaultReasoningEffort,
    undefined,
  );
});
test('wire metadata keeps input independent from total and ignores private fields', () => {
  for (const [protocol, payload] of [
    ['gemini', { models: [{ name: 'models/private', inputTokenLimit: 10, outputTokenLimit: 20 }] }],
    [
      'anthropic-messages',
      { data: [{ id: 'private', max_input_tokens: 10, max_tokens: 20, apiKey: 'ignored' }] },
    ],
  ])
    assert.deepEqual(parseProtocolModelCatalog(protocol, payload), [
      { id: 'private', name: 'private', metadata: { maxInputTokens: 10, maxOutputTokens: 20 } },
    ]);
  assert.deepEqual(
    parseProtocolModelCatalog('chat-completions', {
      data: [
        {
          id: 'a',
          context_length: 111,
          top_provider: { max_completion_tokens: 20 },
          architecture: { input_modalities: ['text', 'image'] },
        },
      ],
    })[0].metadata,
    { contextWindow: 111, maxOutputTokens: 20, capabilities: { imageInput: true } },
  );
});
