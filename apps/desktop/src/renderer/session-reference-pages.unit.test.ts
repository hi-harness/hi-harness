import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createReferenceSessionReader,
  loadReferencePages,
  referenceGroups,
} from './session-reference-pages.js';
const sources = [
  { id: 'codex', label: 'Codex', iconUrl: '/codex.png' },
  { id: 'archive', label: 'archive', iconUrl: '/archive.png' },
];

test('an unavailable source cannot hide successful sources, and failed next pages preserve existing data and cursor', async () => {
  const pages = await loadReferencePages(sources, '', async ({ sourceId }) => {
    if (sourceId === 'archive') throw Error('not_connected');
    return { items: [{ id: 'one', title: 'available' }], nextCursor: 'cursor' };
  });
  assert.equal(referenceGroups(pages).flatMap((group) => group.items).length, 1);
  assert.equal(pages[1]!.failed, true);
  const next = await loadReferencePages(
    sources,
    '',
    async () => {
      throw Error('network');
    },
    pages,
  );
  assert.deepEqual(
    referenceGroups(next).map((group) => group.items),
    referenceGroups(pages).map((group) => group.items),
  );
  assert.equal(next[0]!.nextCursor, 'cursor');
});

test('warmed first pages deduplicate opening, expire and never cross identity or cache searches', async (t) => {
  let scope = 'account-a';
  let calls = 0;
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = createReferenceSessionReader(
    async () => {
      calls++;
      await gate;
      return { items: [{ id: String(calls), title: scope }] };
    },
    () => scope,
  );
  const input = { sourceId: 'archive:one', query: '' };
  const warming = read(input);
  assert.equal(read(input), warming, 'opening shares the pending warmup');
  assert.equal(calls, 1);
  release();
  await warming;
  assert.equal(read(input), warming, 'reopening reuses the ready first page');
  await read({ ...input, query: 'new search' });
  await read({ ...input, query: 'new search' });
  assert.equal(calls, 3, 'searches remain fresh');
  await read({ ...input, cursor: '10' });
  assert.equal(calls, 4);
  scope = 'account-b';
  await read(input);
  assert.equal(calls, 5, 'identity switches do not reuse old candidates');
  now += 30_001;
  await read(input);
  assert.equal(calls, 6, 'expired history is refreshed');
});
