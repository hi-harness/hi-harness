import assert from 'node:assert/strict';
import test from 'node:test';
import {
  linkedArtifact,
  parseMarkdownBlocks,
  tokenizeInline,
  tableColumns,
  sameBlock,
} from '../dist/ui/markdown.js';

test('tables interrupt prose, keep escaped and inline pipes, and align missing cells', () => {
  const [text, table] = parseMarkdownBlocks(
    'Results\r\n| Item | Reply |\n|:---|---:|\n|A\\|B|`a|b`|\n|short|',
  );
  assert.equal(text.text, 'Results');
  assert.deepEqual(table.headers, ['Item', 'Reply']);
  assert.deepEqual(table.rows, [
    ['A|B', '`a|b`'],
    ['short', ''],
  ]);
  assert.deepEqual(tableColumns(table.headers, table.rows, 350), [174, 174]);
  assert.deepEqual(
    tableColumns(['a', 'b', 'c', 'd'], [['![x](img)', 'b', 'c', 'd']], 350),
    [168, 104, 104, 104],
  );
  assert.equal(parseMarkdownBlocks('a | b\n:|:')[0].type, 'paragraph');
});

test('streamed code remains literal and complete Markdown blocks can be reused', () => {
  const text = 'Title\n\n```md\n  ![file](./image.png)\n|a|b|\n|---|---|';
  const before = parseMarkdownBlocks(text);
  const after = parseMarkdownBlocks(text + '\n```\nNext');
  assert.ok(sameBlock(before[0], after[0]));
  assert.ok(sameBlock(before[1], after[1]));
  assert.equal(after[1].code, '  ![file](./image.png)\n|a|b|\n|---|---|');
  assert.equal(sameBlock(after[2], before[0]), false);
});

test('host file references preserve names, Unicode, spaces and source lines without opening arbitrary URLs', () => {
  const parse = (text) => tokenizeInline(text)[0];
  assert.deepEqual(parse('[Note](/Users/demo/A%20B/报告(2).md#L42)'), {
    kind: 'file',
    label: 'Note',
    path: '/Users/demo/A B/报告(2).md#L42',
    filename: '报告(2).md:42',
  });
  assert.equal(parse('[Note](reports/week.pdf)').kind, 'file');
  assert.equal(parse('[Note](file:///Users/demo/report.pdf)').path, '/Users/demo/report.pdf');
  assert.equal(parse('[Note](C:/docs/readme.md)').kind, 'file');
  assert.equal(parse('`[Note](/private/file)`').kind, 'code');
  assert.equal(
    parse('[Help](https://example.test/guide_(iOS))').url,
    'https://example.test/guide_(iOS)',
  );
  for (const path of [
    '//evil/path',
    '/%2Fserver/doc',
    'javascript:alert(1)',
    'file://remote/private/file',
    'file:////remote/file',
    '/Users/%00test',
    '/v1/chat/private',
    '/abc%F0',
    'https://user:password@host/path',
  ])
    assert.deepEqual(parse('[text](' + path + ')'), { kind: 'text', value: 'text' });
});

test('file preview requires an exact, unambiguous conversation artifact path', () => {
  const pdf = { id: 'pdf', path: './reports/week.pdf' };
  assert.equal(linkedArtifact(pdf.path, [pdf, { path: './other/week.pdf' }]), pdf);
  assert.equal(linkedArtifact(pdf.path, [pdf, { ...pdf, id: 'other' }]), undefined);
  assert.equal(linkedArtifact('week.pdf', [pdf]), undefined);
  assert.equal(linkedArtifact('../reports/week.pdf', [pdf]), undefined);
});
