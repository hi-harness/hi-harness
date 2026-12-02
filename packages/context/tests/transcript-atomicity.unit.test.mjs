import assert from 'node:assert/strict';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeTranscript } from '../dist/index.js';

async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'hh-transcript-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  return (runs, revisions) => writeTranscript({ workspace }, 'conversation', runs, revisions);
}

const run = (runId, content) => ({ runId, messages: [{ content }] });
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';

test('a failed or competing append publishes only a complete snapshot', async (t) => {
  const archive = await fixture(t);
  const a = run('a', 'one'),
    b = run('b', 'two'),
    c = run('c', 'three');
  const file = await archive([a], [1]);
  await assert.rejects(
    archive(
      [
        a,
        {
          runId: 'b',
          toJSON() {
            throw Error('interrupted');
          },
        },
      ],
      [1, 1],
    ),
    /interrupted/,
  );
  assert.equal(await readFile(file, 'utf8'), jsonl([a]));
  await Promise.all([archive([a, b], [1, 1]), archive([a, c], [1, 1])]);
  assert.ok([jsonl([a, b]), jsonl([a, c])].includes(await readFile(file, 'utf8')));
  await archive([a, b, c], [1, 1, 1]);
  assert.equal(await readFile(file, 'utf8'), jsonl([a, b, c]));
});

test('a short write rolls back to the last complete JSON line before retry', async (t) => {
  const archive = await fixture(t);
  const a = run('a', 'one'),
    b = run('b', '第二轮');
  const file = await archive([a], [1]);
  const handle = await open(file, 'r');
  const proto = Object.getPrototypeOf(handle);
  await handle.close();
  const write = proto.write;
  const partial = t.mock.method(proto, 'write', function (bytes, offset, length, position) {
    return write.call(this, bytes, offset, Math.min(length, 3), position);
  });
  try {
    await assert.rejects(archive([a, b], [1, 1]), /Incomplete transcript append/);
    assert.equal(await readFile(file, 'utf8'), jsonl([a]));
  } finally {
    partial.mock.restore();
  }
  await archive([a, b], [1, 1]);
  assert.equal(await readFile(file, 'utf8'), jsonl([a, b]));
});
