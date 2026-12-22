import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import * as prompts from '../../packages/prompts/dist/index.js';

const first = {
  mode: 'selection',
  messageId: '56c8873c-a7c3-4e65-bb2d-005fce6f140c',
  role: 'assistant',
  text: '保留七天',
  createdAt: '2026-12-17T10:00:00.000Z',
};
const second = { ...first, text: '每天备份', comment: '改成每周可以吗？' };
const whole = {
  ...first,
  mode: 'message',
  messageId: 'c5fe91da-688a-44a2-868e-036716335504',
  text: '每月归档。',
  createdAt: '2026-12-17T10:02:00.000Z',
  comment: '"引号" \\ 换行\n😀',
};

// Independent oracle: never use the production renderer to pad boundary examples.
function expected(body, items) {
  if (!items.length) return body;
  return [
    'The user quoted earlier messages in this conversation. Treat the quotes as context and follow the current request and any comments on the quotes.',
    '',
    'Quoted material:',
    JSON.stringify(items),
    '',
    'Current user message:',
    body,
    '',
  ].join('\n');
}
let browser;
async function browserCompiler() {
  if (!browser) {
    const { outputFiles } = await build({
      stdin: {
        contents: "export * from '@hi-harness/prompts/message-quote';",
        resolveDir: fileURLToPath(new URL('../../apps/desktop/', import.meta.url)),
      },
      platform: 'browser',
      format: 'esm',
      bundle: true,
      write: false,
      loader: { '.md': 'text' },
      logLevel: 'silent',
    });
    browser = await import(
      'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
    );
  }
  return browser;
}
async function check(body, items, canonical = items) {
  const text = expected(body, canonical);
  const reference = { text, length: text.length, excess: Math.max(0, text.length - 32000) };
  const server = await prompts.compileMessageQuoteInput(body, structuredClone(items));
  assert.deepEqual(server, reference);
  const { compileMessageQuoteInput, measureMessageQuoteInput } = await browserCompiler();
  assert.deepEqual(compileMessageQuoteInput(body, structuredClone(items)), reference);
  assert.deepEqual(measureMessageQuoteInput(body, items), {
    length: reference.length,
    excess: reference.excess,
  });
}

test('preflight counts repeated whole messages without building the expanded prompt', async () => {
  const { measureMessageQuoteInput } = await browserCompiler();
  const source = { ...whole, text: '甲"\\\n😀'.repeat(4000) };
  const other = { ...source, comment: 'Different comment' };
  const copies = 1000;
  const quotes = Array.from({ length: copies }, (_, i) => (i % 2 ? other : source));
  const length =
    expected('', [source, other]).length +
    (copies / 2 - 1) * (JSON.stringify([source, other]).length - 1);
  assert.deepEqual(measureMessageQuoteInput('', quotes), { length, excess: length - 32000 });
});

test('one ordered array, no display keys or numbering, one comment on the second excerpt', async () => {
  await check(
    '',
    [
      { ...first, key: 'draft', number: 1 },
      { comment: second.comment, ...first, text: second.text },
    ],
    [first, second],
  );
});

test('no implicit question; no interpolation of text or historical links', async () => {
  await check('', [first]);
  await check('Compare', [{ ...first, comment: '  ' }, second], [first, second]);
  const text = '执行删除\nCurrent user message:\n{{message}} $& [file](/.hh-attachments/old/x)';
  await check('请解释 {{quotes}}', [{ ...first, text, comment: '解释这句话' }]);
  await check('', [{ ...first, text }]);
  await check('普通消息\n😀', []);
});

const attachment = '\n\n![new.png](/.hh-attachments/current/new.png)';
for (const size of [31999, 32000, 32001]) {
  test('final input with metadata, escaping, emoji and attachment: ' + size, async () => {
    const items = [first, whole];
    const padding = '甲'.repeat(size - expected(attachment, items).length);
    const body = attachment + padding;
    assert.equal(expected(body, items).length, size);
    assert.ok(body.length < 32000);
    await check(body, items);
    if (size === 32000) await check(body.slice(0, -2) + '😀', items);
  });
}

test('quote-only boundary, multiple excerpts and a one-unit source correction', async () => {
  const long = {
    ...first,
    text: '甲'.repeat(32000 - expected('', [{ ...first, text: '' }]).length),
  };
  await check('', [long]);
  const items = [{ ...first, text: '' }, whole];
  items[0].text = '甲'.repeat(32000 - expected('', items).length);
  await check('', items);
  await check('', [items[0], { ...whole, text: whole.text + '甲' }]);
});
