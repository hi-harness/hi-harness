import { roomDocument } from './room.mjs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { complete, questions, save, stream, tier } from './common.mjs';

const service = join(process.env.LINGER_ROOT, 'apps/node-services');
const load = (name) => import(pathToFileURL(join(service, 'src/memory', name + '.ts')).href);
const postgres = createRequire(join(service, 'package.json'))('postgres');
const { MemoryChunkIndex } = await load('chunk-index');
const { SessionFactIndex } = await load('session-fact-index');
const { extractWindowBatch } = await load('session-fact-extraction');
const { queryPersonalKnowledge } = await load('knowledge-query');
const { contentHash } = await load('search/source-store');
const dataRoot = process.env.PGHOST;
if (!dataRoot?.startsWith('/tmp/snr-')) throw Error('Use linger_db.py');
const sql = postgres({
  host: dataRoot,
  port: Number(process.env.PGPORT),
  username: 'snr',
  database: 'postgres',
  max: 4,
});
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const runner = async (_meta, fn) =>
  fn({
    async call(req) {
      const prompt =
        req.instructions +
        '\n\n---\n' +
        req.input +
        '\n\nOutput ONLY valid JSON matching the provided JSON Schema.';
      const rawText = await complete('organize', prompt, undefined, req.outputSchema);
      const output = JSON.parse(rawText);
      const error = req.validate?.(output);
      if (error) throw Error(error);
      return { output, rawText };
    },
  });

try {
  const identity = {
    tenant_id: 'eval_tenant',
    agent_id: 'eval_agent',
    user_artifact_owner_actor_id: 'eval_user',
  };
  const chunkIndex = new MemoryChunkIndex({ dataRoot, sql });
  const factIndex = new SessionFactIndex({
    sql,
    extract: (batch, owner) => extractWindowBatch(batch, owner, runner),
    concurrency: 2,
  });
  chunkIndex.factIndex = factIndex;
  // One room in this fixture. Linger indexes a session document per date.
  const room = 'room_chat_' + sha256('chat').slice(0, 8);
  const dates = Map.groupBy(stream, (r) => r.timestamp.slice(0, 10));
  const start = performance.now();
  for (const [date, turns] of dates) {
    const content = roomDocument(turns);
    const anchorPath = 'memory-state/evidence/' + date + '/sessions/' + room + '.md';
    const id = sha256(
      [
        identity.tenant_id,
        identity.agent_id,
        identity.user_artifact_owner_actor_id,
        anchorPath,
      ].join(':'),
    );
    const hash = contentHash(content);
    await chunkIndex.indexDatabaseSource(
      {
        schemaVersion: 1,
        id,
        identity,
        anchorPath,
        anchorHash: hash,
        contentHash: hash,
        title: date + ' chat',
        sourceUri: 'teamhub://room/' + room + '/' + date,
        date,
        sourceKind: 'room_message',
        originKind: 'room',
        sourceVersion: hash,
        representationFormat: 'markdown',
        metadata: { room_id: room },
      },
      content,
    );
  }
  console.log('Linger sources', dates.size);
  const { windows, failed } = await factIndex.syncAgent(identity.agent_id);
  if (failed) throw Error('Linger failed windows: ' + failed);
  const ms = Math.round(performance.now() - start);
  const [{ chunks, facts }] = await sql.unsafe(
    'SELECT (SELECT count(*)::int FROM memory_index.chunks) AS chunks, (SELECT count(*)::int FROM memory_index.session_facts) AS facts',
  );
  const build = { ms, sources: dates.size, windows, failed, chunks, facts };
  console.log(build);
  const recall = [];
  for (const query of questions) {
    const t = performance.now();
    const resp = await queryPersonalKnowledge(
      dataRoot,
      { ...identity, query },
      { chunkSearch: chunkIndex },
    );
    const ms = +(performance.now() - t).toFixed(2);
    const facts = (resp.facts || [])
      .slice(0, 5)
      .map(
        (f, i) =>
          '[Fact ' +
          (i + 1) +
          '] (' +
          (f.mentionedAt || f.occurredStart || '') +
          ') ' +
          (f.speaker ? f.speaker + ': ' : '') +
          f.text,
      );
    const chunks = (resp.items || [])
      .slice(0, 5)
      .map(
        (it, i) =>
          '[Chunk ' +
          (i + 1) +
          '] (' +
          (it.title || '') +
          ') ' +
          (it.content || it.snippet || it.excerpt || JSON.stringify(it)),
      );
    const kept = [
      ...facts.slice(0, 3),
      ...chunks.slice(0, 2),
      ...facts.slice(3),
      ...chunks.slice(2),
    ].slice(0, 5);
    recall.push({
      ms,
      count: kept.length,
      context: kept.join('\n\n'),
      facts: facts.length,
      chunks: chunks.length,
    });
  }
  save({ engine: 'linger', tier, build, recall });
} finally {
  await sql.end();
}
