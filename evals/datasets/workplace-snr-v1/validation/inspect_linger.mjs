// Replay Linger's native language check on the exact output. No new model calls.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { roomDocument } from './room.mjs';

const root = join(process.env.LINGER_ROOT, 'apps/node-services/src/memory');
const { chunkSource } = await import(pathToFileURL(join(root, 'search/chunks.ts')).href);
const { factWindows, normalizeExtractedFacts, writtenLikeSource } = await import(
  pathToFileURL(join(root, 'session-fact-extraction.ts')).href
);
const lines = (file) =>
  readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x));
const events = lines(new URL('./stream-30.jsonl', import.meta.url)).map(({ time, text }, i) => ({
  turn_id: i + 1,
  timestamp: time,
  text,
  channel: 'chat',
}));
const windows = new Map();
for (const turns of Map.groupBy(events, (event) => event.timestamp.slice(0, 10)).values()) {
  for (const w of factWindows(chunkSource(roomDocument(turns)))) windows.set(w.sha256, w.text);
}
const observations = [
  { total: 0, original: 0, withoutMetadata: 0 },
  { total: 0, original: 0, withoutMetadata: 0 },
];
const seen = new Map();
for (const call of lines(process.argv[2])) {
  if (call.cell !== 'linger-30' || call.stage !== 'organize' || !call.ok) continue;
  for (const row of JSON.parse(call.response).windows) {
    const source = windows.get(row.window_sha256);
    assert(source, 'unexpected Linger window');
    const attempt = seen.get(row.window_sha256) ?? 0;
    seen.set(row.window_sha256, attempt + 1);
    const sample = observations[attempt];
    for (const { what } of normalizeExtractedFacts(row)) {
      sample.total++;
      sample.original += Number(writtenLikeSource(what, source));
      sample.withoutMetadata += Number(
        writtenLikeSource(what, source.replace(/^Message metadata: .*\n?/gmu, '')),
      );
    }
  }
}
assert.equal(seen.size, windows.size);
console.log(JSON.stringify({ windows: windows.size, attempts: observations }));
