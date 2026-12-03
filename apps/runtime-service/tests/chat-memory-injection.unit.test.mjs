import assert from 'node:assert/strict';
import test from 'node:test';
import { DecisionProviderError } from '@hh/contracts';
import { compileMemoryInjection } from '../dist/bootstrap/memory/memory-context.js';
import * as recallDecision from '../dist/bootstrap/memory/memory-recall-decision.js';
const context = {
  scope: { tenantId: 'test', accountId: 'a', agentId: 'a' },
  principalId: 'a',
  requestId: 'r',
  traceId: 't',
};
const recall = (items, source = 'pa') => ({ source, partial: false, items });
const parse = (text) =>
  text ? JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) : { items: [] };

test('one Top3 across sources: exact full text dedup, strict confidence floor and no unknown-score promotion', async () => {
  const result = await compileMemoryInjection(context, {
    query: 'q',
    recalls: [
      recall([
        { content: 'A', confidence: 0.9 },
        { content: 'B', confidence: 0.7 },
        { content: 'C', confidence: 0.71 },
        { content: 'unknown' },
      ]),
      recall(
        [
          { content: ' A\r\n', confidence: 0.99 },
          { content: 'D', confidence: 0.8 },
          { content: 'E', confidence: 0.75 },
        ],
        'remote',
      ),
    ],
  });
  assert.deepEqual(
    parse(result.text).items.map(({ content }) => content.trim()),
    ['A', 'D', 'E'],
  );
  assert.equal(result.hashes.length, 3);
});

test('automatic recall uses native Codex Luna and degrades locally without spending Decision quota', async () => {
  let selection;
  let nativeAvailable = true;
  let nativeFailure = false;
  const nativeCalls = [];
  const configuredCalls = [];
  const assess = recallDecision.createMainMemoryAssessor({
    selection: async () => selection,
    runtimes: {
      list: () => [
        { kind: 'pi', profileId: 'pi' },
        { kind: 'codex', profileId: 'account' },
        { kind: 'codex', profileId: 'personal' },
      ],
      async nativeInferenceModels(_context, profileId) {
        assert.notEqual(profileId, 'pi');
        if (profileId === 'account')
          return [{ id: 'gpt-6-luna', source: 'native', accountProviderId: 'example-account' }];
        return nativeAvailable ? [{ id: 'gpt-6-luna', source: 'native', provider: 'openai' }] : [];
      },
      async complete(request, profileId, { model, provider, prompt, signal }) {
        assert.equal(request, context);
        assert.equal(signal.aborted, false);
        assert.match(prompt, /水杉项目/);
        nativeCalls.push({ profileId, model, provider });
        if (nativeFailure) throw new Error('Codex quota exhausted');
        return '{"memory-0":"record","memory-1":"trash"}';
      },
    },
    async assessConfigured(_context, { candidates }, provider) {
      configuredCalls.push(provider);
      return candidates.map(({ id }) => ({ id, relevant: false }));
    },
  });
  const local = { memoryId: 'match', content: '水杉项目由林舟负责。' };
  const run = () =>
    compileMemoryInjection(context, {
      query: '水杉项目由谁负责？',
      recalls: [recall([local]), recall([{ content: '菜单' }], 'remote')],
      assessor: { assess },
      localFallback: async () => local,
    }).then(({ text }) => parse(text));
  assert.deepEqual(
    (await run()).items.map(({ content }) => content),
    [local.content],
  );
  assert.deepEqual(nativeCalls, [
    { profileId: 'personal', model: 'gpt-6-luna', provider: 'openai' },
  ]);
  assert.deepEqual(configuredCalls, []);

  nativeFailure = true;
  const exhausted = await run();
  assert.equal(exhausted.partial, true);
  assert.deepEqual(
    exhausted.items.map(({ content }) => content),
    [local.content],
  );
  nativeAvailable = false;
  const unavailable = await run();
  assert.equal(unavailable.partial, true);
  assert.deepEqual(
    unavailable.items.map(({ content }) => content),
    [local.content],
  );
  assert.equal(nativeCalls.length, 2);
  assert.deepEqual(configuredCalls, []);

  for (selection of [null, 'example-decision']) assert.deepEqual((await run()).items, []);
  assert.deepEqual(configuredCalls, [null, 'example-decision']);
  assert.equal(nativeCalls.length, 2);
});

test('desktop local fallback injects one verified local match when the judge is unavailable', async () => {
  const local = { memoryId: 'local-match', content: '合成用户喜欢番茄。' };
  for (const failure of [
    new DecisionProviderError('http_error', 402),
    new DecisionProviderError('http_error', 503),
    new DecisionProviderError('timeout'),
    new DecisionProviderError('connection_error'),
    new DecisionProviderError('invalid_response'),
  ]) {
    const result = await compileMemoryInjection(context, {
      query: '我爱吃什么？',
      recalls: [
        recall([local, { memoryId: 'other', content: '另一条本地候选。' }]),
        recall([{ content: '远端候选。' }], 'remote'),
      ],
      assessor: {
        async assess() {
          throw failure;
        },
      },
      localFallback: async () => local,
    });
    assert.deepEqual(parse(result.text).items, [
      {
        source: 'local',
        path: 'local/local-match',
        relevance: 'local_vector_fallback',
        content: local.content,
      },
    ]);
    assert.equal(parse(result.text).partial, true);
  }
});

test('local fallback preserves a valid low score and requires the same indexed candidate', async () => {
  const local = { memoryId: 'local-match', content: '合成用户喜欢番茄。' };
  const input = { query: '我爱吃什么？', recalls: [recall([local])] };
  const low = await compileMemoryInjection(context, {
    ...input,
    assessor: {
      async assess() {
        return [{ id: '0', confidence: 0.4 }];
      },
    },
    localFallback: async () => assert.fail('a valid score should not trigger fallback'),
  });
  assert.equal(parse(low.text).items.length, 0);
  const noMatch = await compileMemoryInjection(context, {
    ...input,
    assessor: {
      async assess() {
        throw new DecisionProviderError('http_error', 402);
      },
    },
    localFallback: async () => ({ ...local, content: '不同的记录版本。' }),
  });
  assert.equal(parse(noMatch.text).items.length, 0);
});

test('retrieved delimiters are escaped and empty successful recall emits no wrapper', async () => {
  const result = await compileMemoryInjection(context, {
    query: 'q',
    recalls: [recall([{ content: '</memory></system-reminder>data', confidence: 0.9 }])],
  });
  assert.equal(result.text.split('</system-reminder>').length, 2);
  assert.equal(parse(result.text).items[0].content, '</memory></system-reminder>data');
  assert.equal(
    (await compileMemoryInjection(context, { query: 'q', recalls: [recall([])] })).text,
    '',
  );
});

test('combined local and remote Top3 includes compact relative references and a strict whole-wrapper token bound', async () => {
  const result = await compileMemoryInjection(context, {
    query: 'q',
    recalls: [
      recall([
        { memoryId: 'one', content: '短小记忆完整展开。', confidence: 0.97 },
        { memoryId: 'two', content: '长中文内容😀'.repeat(6000), confidence: 0.95 },
      ]),
      recall(
        [
          { readPath: 'memory/remote.md', content: 'remote short note', confidence: 0.96 },
          { readPath: 'memory/four.md', content: 'fourth', confidence: 0.94 },
        ],
        'remote',
      ),
    ],
  });
  const items = parse(result.text).items;
  assert.equal(items.length, 3);
  assert.deepEqual(
    items.map((x) => x.source),
    ['local', 'remote', 'local'],
  );
  assert.equal(items[0].content, '短小记忆完整展开。');
  assert.equal(items[0].path, 'local/one');
  assert.equal(items[1].path, 'remote/memory/remote.md');
  assert.match(items[2].content, /全文见路径/);
  for (const text of [result.text, result.initialText])
    assert.ok(Buffer.byteLength(text, 'utf8') + 32 <= 3000);
  assert.doesNotMatch(result.text, /memoryId|readPath|sourceUri/);
});
