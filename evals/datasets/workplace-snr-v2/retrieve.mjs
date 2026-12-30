import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import {
  createMemoryService,
  createEmbeddingProvider,
  parseMemoryConfiguration,
} from '../../../packages/memory/dist/index.js';
import { openSqliteStorage } from '../../../plugins/storage/sqlite/dist/index.js';

const [engine, root, ...users] = process.argv.slice(2);
assert(['hh', 'linger'].includes(engine) && users.length);
const model = {
  provider: 'local-onnx',
  model: 'towing/gte-small-zh',
  artifactPath: process.env.GTE,
  dtype: 'q8',
  dimensions: 512,
};
const render = (row) => row.time + ' ' + row.text;
async function index(rows, user) {
  if (engine === 'linger') {
    const repo = process.env.LINGER;
    const path = 'apps/node-services/src/bm25.ts';
    const rev = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(rev, 'd4dd925502d4540788a31a8f43ac97996a3c29c7');
    assert.deepEqual(
      readFileSync(join(repo, path)),
      execFileSync('git', ['-C', repo, 'show', rev + ':' + path]),
    );
    const { searchBm25 } = await import(pathToFileURL(join(repo, path)));
    const docs = rows.map((row) => ({ value: row.id, text: render(row) }));
    return {
      search: async (q) =>
        searchBm25(docs, q)
          .slice(0, 5)
          .map((x) => x.value),
      close: async () => {},
    };
  }
  const ctx = {
    scope: { tenantId: 'eval', accountId: 'snr-' + user, agentId: 'eval' },
    principalId: 'eval',
    requestId: 'eval',
    traceId: 'eval',
  };
  const dir = mkdtempSync(join(tmpdir(), 'snr-run-'));
  const db = await openSqliteStorage({ dataRoot: dir });
  let service;
  async function close() {
    await service?.close();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    const config = parseMemoryConfiguration(
      { enabled: true, embedding: model, graph: { enabled: false } },
      dir,
    );
    const embedding = await createEmbeddingProvider(model);
    service = await createMemoryService({ storage: db.memory.documents, config, embedding });
    for (const row of rows) {
      await service.upsert(ctx, {
        memoryId: row.id,
        operationId: 'add-' + row.id,
        expectedRevision: null,
        format: 'text',
        content: render(row),
        source: { kind: 'document', id: row.id, occurredAt: row.time },
        buildGraph: false,
      });
    }
    const deadline = Date.now() + 600000;
    for (;;) {
      const { jobs } = await service.status(ctx);
      if (jobs.failed || Date.now() > deadline)
        throw new Error('index unavailable ' + JSON.stringify(jobs));
      if (!jobs.pending && !jobs.processing) break;
      await sleep(50);
    }
    return {
      close,
      async search(query) {
        const r = await service.recall(ctx, {
          query,
          mode: 'hybrid',
          includeGraph: false,
          rerank: false,
          topK: 5,
          maxContentChars: 4000,
          now: '2026-07-01T00:00:00Z',
        });
        assert(
          !r.partial && r.channels.vector.state === 'used' && r.channels.keyword.state === 'used',
          JSON.stringify(r.channels),
        );
        return r.items.map((x) => x.memoryId);
      },
    };
  } catch (e) {
    await close();
    throw e;
  }
}
for (const name of users) {
  const user = Number(name);
  const data = readFileSync(join(root, name + '.input.json'), 'utf8').trim();
  const inputHash = createHash('sha256').update(data).digest('hex');
  const plan = JSON.parse(data);
  for (const tier of [30, 200, 1000]) {
    const file = join(root, [engine, name, tier, 'json'].join('.'));
    if (existsSync(file)) continue;
    const start = performance.now();
    const db = await index(plan.streams[tier], user);
    const build = { ms: performance.now() - start, events: tier, llmCalls: 0 };
    try {
      const runs = [];
      for (const q of plan.questions) {
        const t = performance.now();
        const ids = await db.search(q);
        runs.push({ ids, ms: performance.now() - t, llmCalls: 0 });
      }
      writeFileSync(file, JSON.stringify({ inputHash, engine, user, tier, build, runs }) + '\n');
      console.log(user, tier, Math.round(build.ms));
    } finally {
      await db.close();
    }
  }
}
