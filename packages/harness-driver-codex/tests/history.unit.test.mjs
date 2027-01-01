import assert from 'node:assert/strict';
import test from 'node:test';
import { codexHistoryProtocol } from '../dist/adapters/codex-history.js';

const hidden = { id: 'hidden', updatedAt: 1 };
const visible = { id: 'visible', name: 'Visible', updatedAt: 2 };
const history = (request) =>
  codexHistoryProtocol(
    { request },
    Promise.resolve(),
    { cwd: '/workspace' },
    (thread) => thread.id === hidden.id,
  );

test('a filtered thread uses no place on the requested history page', async () => {
  const cursors = [];
  const service = history(async (method, { cursor, limit }) => {
    assert.equal(method, 'thread/list');
    assert.equal(limit, 1);
    cursors.push(cursor);
    return cursor
      ? { data: [visible], nextCursor: 'later' }
      : { data: [hidden], nextCursor: 'next' };
  });
  const page = await service.list('', undefined, 1);
  assert.deepEqual(
    page.items.map(({ id }) => id),
    ['visible'],
  );
  assert.equal(page.nextCursor, 'later');
  assert.deepEqual(cursors, [undefined, 'next']);
});

test('history aborts when the native server repeats the same cursor', async () => {
  const service = history(async () => ({ data: [hidden], nextCursor: 'stuck' }));
  await assert.rejects(service.list('', 'stuck', 1), /cursor did not advance/);
});

test('native history refuses a response belonging to a different thread', async () => {
  const service = history(async () => ({ thread: { ...visible, turns: [] } }));
  await assert.rejects(service.read('another-thread'), /identity mismatch/);
});

test('untitled native chats carry an empty title and leave original names or previews in place', async () => {
  const service = history(async () => ({
    data: [
      { id: 'empty', name: ' ', updatedAt: 1 },
      { ...visible, name: '未命名 Codex 会话' },
      { id: 'preview', preview: '用户文本 Ω', updatedAt: 3 },
    ],
    nextCursor: null,
  }));
  const { items } = await service.list('');
  assert.deepEqual(
    items.map((item) => item.title),
    ['', '未命名 Codex 会话', '用户文本 Ω'],
  );
});
