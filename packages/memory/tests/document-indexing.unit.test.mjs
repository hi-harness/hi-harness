import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chunkMemory, tokenizeMemoryText } from '../dist/chunking.js';
import { parseMemoryConfiguration, resolveChunkingOptions } from '../dist/config.js';
import { createEmbeddingProvider } from '../dist/index.js';
import { createGraphExtractor } from '../dist/graph-extraction.js';

const options = { strategy: 'markdown', maxChars: 128, overlapChars: 12 };

test('Markdown respects fences and title hierarchy while quotes remain exact source slices', () => {
  const content =
    '---\ntitle: 测试\n---\n# 父标题\n\n## 子标题\n正文。\n\n~~~js\n# 这不是标题\nconsole.log("你好");\n~~~\n\n## 后续\n完成。';
  const chunks = chunkMemory({ content, format: 'markdown' }, options);
  assert(chunks.length >= 3);
  for (const chunk of chunks)
    assert.equal(content.slice(chunk.sourceSpan.start, chunk.sourceSpan.end), chunk.content);
  const fenced = chunks.find((chunk) => chunk.content.includes('console.log'));
  assert.deepEqual(fenced.headingPath, ['父标题', '子标题']);
  assert(
    !chunks.some((chunk) => chunk.headingPath.some((heading) => heading.includes('这不是标题'))),
  );
  assert(chunks.some((chunk) => chunk.contextText === 'Markdown frontmatter'));
});

test('window splitting covers all source and does not cut emoji surrogate pairs', () => {
  const content = '😀甲乙丙丁'.repeat(100);
  const chunks = chunkMemory(
    { content, format: 'text' },
    { strategy: 'window', maxChars: 128, overlapChars: 12 },
  );
  assert.equal(chunks[0].sourceSpan.start, 0);
  assert.equal(chunks.at(-1).sourceSpan.end, content.length);
  for (const chunk of chunks) {
    assert.equal(chunk.content, content.slice(chunk.sourceSpan.start, chunk.sourceSpan.end));
    assert(Array.from(chunk.content).length <= 128);
    assert(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u.test(chunk.content));
  }
});

test('tokenizer preserves Chinese names, negation and identifier components', () => {
  const terms = tokenizeMemoryText('李明不喜欢 TABLE_NAME 和 foo_bar');
  assert(terms.includes('李明'));
  assert(terms.includes('不喜'));
  assert(terms.includes('table_name'));
  assert(terms.includes('table'));
  assert.deepEqual(terms, tokenizeMemoryText('李明不喜欢 table_name 和 FOO_BAR'));
  assert(tokenizeMemoryText('table_name负责memory模块').includes('table_name'));
  assert(tokenizeMemoryText('table_name负责memory模块').includes('memory'));
});

test('memory configuration separates optional models and rejects invalid boundaries', () => {
  const config = parseMemoryConfiguration({ graph: { enabled: true } }, '/tmp/example');
  assert.equal(config.graph.enabled, true);
  assert.equal(config.graph.llm.provider, 'model-settings');
  assert.equal(config.embedding, undefined);
  assert.equal(config.chunking.strategy, 'auto');
  assert.throws(() => resolveChunkingOptions({ maxChars: 128, overlapChars: 128 }));
  assert.throws(() =>
    parseMemoryConfiguration(
      {
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'https://user:pass@example.com/v1/embeddings',
        },
      },
      '/tmp/example',
    ),
  );
  assert.throws(() =>
    parseMemoryConfiguration(
      {
        graph: {
          enabled: true,
          llm: {
            provider: 'openai-compatible',
            endpoint: 'http://127.0.0.1:1234/v1/chat/completions',
            model: 'test',
            apiKeyEnv: 'MISSING_MEMORY_KEY',
          },
        },
      },
      '/tmp/example',
    ),
  );
});

function graphJob(extractor, content, source) {
  return {
    jobId: 'job',
    kind: 'graph',
    profile: extractor.profile,
    claimToken: 'claim',
    context: {
      scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
      principalId: 'p',
      requestId: 'r',
      traceId: 'x',
    },
    memoryId: 'm1',
    revision: 1,
    document: { content, ...(source ? { source } : {}) },
    chunks: [
      {
        chunkId: 'c1',
        content,
        sourceSpan: { start: 0, end: content.length },
        headingPath: [],
        searchText: '',
      },
    ],
  };
}
function mockGraphResponse(t, output, inspect) {
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    inspect?.(JSON.parse(init.body));
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output()) } }],
    });
  });
  return 'https://graph.example.test/v1/chat/completions';
}
const extractorAt = (endpoint) =>
  createGraphExtractor({
    provider: 'openai-compatible',
    endpoint,
    model: 'test-extractor',
    timeoutMs: 2000,
    maxOutputTokens: 1000,
  });

test('graph extraction keeps typed source-quoted facts and drops each unsupported item', async (t) => {
  const content = 'Alice (user:a) leads Project (project:p).';
  const endpoint = mockGraphResponse(
    t,
    () => ({
      entities: [
        { id: 'e1', name: 'Alice', type: 'ACTOR', subtype: 'person', identifier: 'user:a' },
        { id: 'e2', name: 'Project', type: 'CONCEPT', subtype: 'project', identifier: 'project:p' },
        { id: 'e3', name: 'Ghost', type: 'PLACE', subtype: 'city' },
      ],
      facts: [
        {
          statement: 'Alice 负责 Project。',
          subject: 'e1',
          predicate: 'responsible_for',
          object: 'e2',
          polarity: 'affirmed',
          status: 'current',
          evidenceRanges: [[1, content.split('\n').length]],
        },
        {
          statement: 'invented',
          subject: 'e1',
          predicate: 'responsible_for',
          object: 'e2',
          polarity: 'affirmed',
          status: 'current',
          evidenceRanges: [[1, 999]],
        },
        {
          statement: 'unknown predicate',
          subject: 'e1',
          predicate: 'leads',
          object: 'e2',
          polarity: 'affirmed',
          status: 'current',
          evidenceRanges: [[1, content.split('\n').length]],
        },
        {
          statement: 'untyped entity',
          subject: 'e3',
          predicate: 'related_to',
          value: 'x',
          polarity: 'affirmed',
          status: 'unknown',
          evidenceRanges: [[1, content.split('\n').length]],
        },
      ],
    }),
    (body) => {
      assert.equal(body.model, 'test-extractor');
      assert(body.messages[0].content.includes(content));
    },
  );
  const extractor = extractorAt(endpoint);
  const facts = await extractor.extract(graphJob(extractor, content));
  assert.equal(facts.length, 1);
  assert.equal(facts[0].predicate, 'responsible_for');
  assert.deepEqual(facts[0].subject, {
    key: 'strong:ACTOR:user:a',
    identity: 'strong',
    name: 'Alice',
    type: 'ACTOR',
    subtype: 'person',
  });
  assert.equal(facts[0].object.key, 'strong:CONCEPT:project:p');
  assert.deepEqual(facts[0].causes, []);
  await extractor.close();
});

test('graph IDs require a source binding to the named entity and preserve opaque ID spelling', async (t) => {
  let content = 'Alice (user:a) leads Project (project:p).';
  let subjectId = 'project:p';
  let objectId = 'user:a';
  let subjectName = 'Alice';
  const endpoint = mockGraphResponse(t, () => ({
    entities: [
      { id: 's', name: subjectName, type: 'ACTOR', subtype: 'person', identifier: subjectId },
      { id: 'o', name: 'Project', type: 'CONCEPT', subtype: 'project', identifier: objectId },
    ],
    facts: [
      {
        statement: 'Alice leads Project.',
        subject: 's',
        predicate: 'responsible_for',
        object: 'o',
        polarity: 'affirmed',
        status: 'current',
        evidenceRanges: [[1, content.split('\n').length]],
      },
    ],
  }));
  const extractor = extractorAt(endpoint);
  const extract = async () => (await extractor.extract(graphJob(extractor, content)))[0];
  const swapped = await extract();
  assert.equal(swapped.subject.identity, 'local');
  assert.equal(swapped.object.identity, 'local');
  content = 'Alice leads Project. Referenced IDs: user:a and project:p.';
  subjectId = 'user:a';
  objectId = 'project:p';
  const unbound = await extract();
  assert.equal(unbound.subject.key, 'local:m1:ACTOR:alice');
  assert.equal(unbound.object.identity, 'local');
  content = 'Alice（user:Ａ） leads Project [project:p].';
  subjectId = 'user:Ａ';
  const fullwidth = await extract();
  assert.equal(fullwidth.subject.key, 'strong:ACTOR:user:Ａ');
  assert.equal(fullwidth.object.key, 'strong:CONCEPT:project:p');
  content = 'Alice (user:A) leads Project (project:p).';
  subjectId = 'user:A';
  const ascii = await extract();
  assert.equal(ascii.subject.key, 'strong:ACTOR:user:A');
  assert.notEqual(ascii.subject.key, fullwidth.subject.key);
  // IM authors appear as 名字[邮箱]; that binds the person across sources.
  content = '红薯[zhang@example.com]：DAU 口径以数据集 206 为准';
  subjectId = 'zhang@example.com';
  subjectName = '红薯';
  const author = await extract();
  assert.equal(author.subject.key, 'strong:ACTOR:zhang@example.com');
  await extractor.close();
});

test('local artifact manifests must hash every file selected by the configured dtype', async (t) => {
  const artifactPath = await mkdtemp(join(tmpdir(), 'hh-memory-artifact-manifest-'));
  t.after(() => rm(artifactPath, { recursive: true, force: true }));
  const required = [
    'config.json',
    'tokenizer_config.json',
    'tokenizer.json',
    'onnx/model_quantized.onnx',
  ];
  for (const missing of required) {
    const files = Object.fromEntries(
      required.filter((name) => name !== missing).map((name) => [name, '0'.repeat(64)]),
    );
    files['onnx/unrelated.onnx'] = '0'.repeat(64);
    await writeFile(
      join(artifactPath, 'memory-model.json'),
      JSON.stringify({
        version: 1,
        model: 'test',
        revision: 'test-revision',
        dimensions: 2,
        maxInputTokens: 16,
        queryPrefix: '',
        documentPrefix: '',
        pooling: 'cls',
        normalize: true,
        files,
      }),
    );
    await assert.rejects(
      createEmbeddingProvider({
        provider: 'local-onnx',
        model: 'test',
        artifactPath,
        dtype: 'q8',
        dimensions: 2,
      }),
      (error) => error.message === 'embedding_artifact_incomplete',
      missing,
    );
  }
});

test('graph time comes only from a quoted literal resolved against the source time', async (t) => {
  let literal = '2026-11-06';
  const content = 'Date 2026-11-06. Invalid 2026-02-31. 昨天发布。';
  const endpoint = mockGraphResponse(t, () => ({
    entities: [{ id: 'e', name: 'meeting', type: 'CONCEPT', subtype: 'meeting' }],
    facts: [
      {
        statement: 'meeting happened',
        subject: 'e',
        predicate: 'occurred',
        value: literal,
        polarity: 'affirmed',
        status: 'current',
        time: literal,
        evidenceRanges: [[1, content.split('\n').length]],
      },
    ],
  }));
  const extractor = extractorAt(endpoint);
  const source = { kind: 'im', id: 's', occurredAt: '2026-11-10T08:00:00+08:00' };
  const job = graphJob(extractor, content, source);
  assert.deepEqual((await extractor.extract(job))[0].time.range, {
    from: '2026-11-06',
    to: '2026-11-07',
    precision: 'day',
  });
  literal = '2026-02-31';
  const invalid = (await extractor.extract(job))[0];
  assert.equal(invalid.time.literal, literal);
  assert.equal(invalid.time.range, undefined);
  literal = '昨天';
  assert.deepEqual((await extractor.extract(job))[0].time.range, {
    from: '2026-11-09',
    to: '2026-11-10',
    precision: 'day',
  });
  // Without a source time, relative words stay literal; upload time is never an anchor.
  assert.equal((await extractor.extract(graphJob(extractor, content)))[0].time.range, undefined);
  literal = '下个月';
  assert.equal((await extractor.extract(job))[0].time, undefined, 'unquoted literal is dropped');
  await extractor.close();
});
