import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { STORES, cases, ids, hash, read } from './common.mjs';
import { tokenizeMemoryText } from '../../../dist/index.js';
import { createSqliteMemoryReader } from '../../../../sqlite-store-shared/dist/index.js';
const idsWithGraph = [];
const all = read(process.env.DATA);
for (const q of all) {
  const db = new DatabaseSync(join(STORES, q.question_id + '_gen.sqlite'), { readOnly: true });
  if (db.prepare('SELECT 1 FROM memory_graph LIMIT 1').get()) idsWithGraph.push(q);
  db.close();
}
assert.equal(all.length, 60);
assert.equal(idsWithGraph.length, 22);
idsWithGraph.sort((a, b) =>
  hash('hh20:' + a.question_id).localeCompare(hash('hh20:' + b.question_id)),
);
const counts = new Map();
assert.deepEqual(
  idsWithGraph
    .filter((q) => {
      const limit = ['single-session-user', 'single-session-assistant'].includes(q.question_type)
        ? 6
        : 20;
      counts.set(q.question_type, (counts.get(q.question_type) || 0) + 1);
      return counts.get(q.question_type) <= limit;
    })
    .map((q) => q.question_id),
  ids,
);
for (const q of cases()) {
  const id = q.question_id;
  const raw = new DatabaseSync(join(process.env.RAW_STORES, id + '_arm4.sqlite'), {
    readOnly: true,
  });
  const mem = new DatabaseSync(join(STORES, id + '_gen.sqlite'), { readOnly: true });
  const chunks = (db) =>
    db
      .prepare(
        "select memory_id,json_extract(value,'$.content') as text from memory_chunks where memory_id glob 'sess_*' order by memory_id,rowid",
      )
      .all();
  assert.equal(hash(JSON.stringify(chunks(raw))), hash(JSON.stringify(chunks(mem))));
  for (const db of [raw, mem]) {
    const d = db.prepare('SELECT tenant,account,agent FROM memory_documents LIMIT 1').get();
    const scope = { tenantId: d.tenant, accountId: d.account, agentId: d.agent };
    const query = tokenizeMemoryText(q.question);
    async function keys() {
      const hits = await createSqliteMemoryReader(db).keywordSearch(scope, query, {}, 150);
      return hits.map((h) => h.memoryId + '/' + h.chunk.chunkId);
    }
    const original = await keys();
    // Check whether historical answer/noans title markers changed lexical ordering.
    db.exec(
      "PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE temp.memory_fts USING fts5(title_tokens,search_text,tokenize='unicode61'); INSERT INTO temp.memory_fts(rowid,title_tokens,search_text) SELECT rowid,replace(replace(title_tokens,'answer','neutral'),'noans','neutral'),search_text FROM main.memory_fts",
    );
    const changed = await keys();
    assert.deepEqual(original, changed, 'Title marker sensitivity: ' + id);
    console.log(id, d.agent, 'unchanged');
    db.close();
  }
}
