import { attachmentMarkdown } from '../attachments.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageMarkdown, MessagePreview, UserMessage } from './message-markdown.js';
import { chartScale } from './chart-data.js';

test('assistant Markdown renders readable structure with inert source HTML and web-only links', () => {
  const text = [
    '## 每周计划',
    '',
    '### 回顾',
    '',
    '**本周重点**与 `notes.md`。',
    '',
    '- 整理事项',
    '  1. 安排时间',
    '',
    '- [ ] 准备材料',
    '- [x] 完成回顾',
    '',
    '[参考](https://example.com/guide) 和 http://example.com/notes',
    '',
    '[本地文件](../notes.md) [命令](javascript:alert(1))',
    '',
    '![行程示意](https://example.com/route.png)',
    '',
    '```sh',
    'printf "<计划>"',
    '  keep_indentation',
    '```',
    '',
    '| 事项 | 时间 |',
    '| --- | --- |',
    '| 整理 | 周五 |',
    '',
    '<script>alert("source")</script>',
  ].join('\n');
  const html = renderToStaticMarkup(<MessageMarkdown text={text} />);
  assert.match(html, /<h2>每周计划<\/h2>/);
  assert.match(html, /<h3>回顾<\/h3>/);
  assert.match(html, /<strong>本周重点<\/strong>/);
  assert.match(html, /<code>notes\.md<\/code>/);
  assert.match(html, /<ol>\s*<li>安排时间<\/li>/);
  assert.equal((html.match(/type="checkbox" disabled=""/g) ?? []).length, 2);
  assert.match(html, /type="checkbox" disabled="" checked=""/);
  assert.equal((html.match(/<a /g) ?? []).length, 2);
  assert.match(html, /href="https:\/\/example\.com\/guide"/);
  assert.match(html, /href="http:\/\/example\.com\/notes"/);
  assert.match(html, /本地文件.*命令/);
  assert.match(html, /行程示意/);
  assert.doesNotMatch(html, /<img|target=|javascript:|route\.png/);
  assert.match(
    html,
    /<pre><code class="language-sh">printf &quot;&lt;计划&gt;&quot;\n  keep_indentation\n<\/code><\/pre>/,
  );
  assert.match(html, /class="markdown-table"><table>/);
  assert.match(html, /<td>周五<\/td>/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test('relative, protocol-relative, control-character and file-scheme links cannot reveal files', () => {
  const html = renderToStaticMarkup(
    <MessageMarkdown
      text={[
        '[相对](../report.md)',
        '[网络](//server/report.md)',
        '[编码网络](/%2Fserver/report.md)',
        '[控制字符](/Users/example/%00report.md)',
        '[文件协议](file:///Users/example/report.md)',
      ].join(' ')}
    />,
  );
  assert.doesNotMatch(html, /<button |<a |href=/);
  assert.match(html, /相对.*网络.*编码网络.*控制字符.*文件协议/);
});

test('local attachment paths survive spaces and Markdown delimiters without formatting user text', () => {
  const path = '/workspace/.hh-attachments/one/图片 [x](y)#?%.gif';
  const text =
    '**literal**\n\n' + attachmentMarkdown({ path, name: '图片 [x](y)#?%.gif', kind: 'image' });
  const html = renderToStaticMarkup(<UserMessage text={text} />);
  assert.match(html, /\*\*literal\*\*/);
  assert.doesNotMatch(html, /<strong>/);
  assert.ok(html.includes('data-image-path="' + path.replaceAll('&', '&amp;') + '"'));
  assert.match(html, /放大预览/);
  const assistant = renderToStaticMarkup(
    <MessageMarkdown text={attachmentMarkdown({ path, name: '结果', kind: 'image' })} />,
  );
  assert.match(assistant, /data-image-path=/);
  const untrusted = renderToStaticMarkup(
    <MessageMarkdown text="![bad](file:///etc/password) ![remote](https://example.com/a.png)" />,
  );
  assert.doesNotMatch(untrusted, /data-image-path=|<img/);
});

const weekly =
  '| Week | Planned (tasks) | Done (tasks) |\n|---|---:|---:|\n| W1 | 5 | 4 |\n| W2 | 7 | 6.50 |';
const marker = '\n\n<!-- chart:line -->';
const assistant = (text: string) =>
  renderToStaticMarkup(<MessageMarkdown assistantMessage text={text} />);

test('a completed chart keeps the takeaway, labels, units and exact values in the reply', () => {
  const text = 'More done.\n\n' + weekly + marker + '\n\n[Source](https://example.com)';
  const html = assistant(text);
  assert.match(html, /<p>More done\.<\/p>/);
  assert.match(html, /aria-valuetext="Week W2, Planned \(tasks\) 7, Done \(tasks\) 6\.50"/);
  assert.equal(html.match(/<polyline /g)?.length, 2);
  assert.match(html, /<a href="https:\/\/example.com\/"/);
  assert.doesNotMatch(html, /chart:line|NaN|Infinity/);
  const preview = renderToStaticMarkup(<MessagePreview text={text} />);
  assert.doesNotMatch(preview, /<button|<svg|chart:line/);
  assert.match(preview, /More done\./);
});

test('only an explicit assistant marker immediately after a table opts it in', () => {
  for (const text of [weekly, weekly + marker.slice(0, -1), weekly + '\n\nOther text' + marker]) {
    const html = assistant(text);
    assert.match(html, /<table>/);
    assert.doesNotMatch(html, /<svg/);
  }
  const plain = renderToStaticMarkup(<MessageMarkdown text={weekly + marker} />);
  assert.match(plain, /<table>/);
  assert.doesNotMatch(plain, /<svg/);
  assert.doesNotMatch(renderToStaticMarkup(<UserMessage text={weekly + marker} />), /<svg/);
  const html = assistant(weekly + marker + '\n\n' + weekly + '\n\n<!-- chart:bar -->');
  assert.equal(html.match(/<figure /g)?.length, 2);
  assert.equal(html.match(/<rect /g)?.length, 4);
});

test('unusable chart data stays readable as a table without dropping or inventing points', () => {
  for (const input of [
    weekly.replace('6.50', ''),
    weekly.replace('6.50', '6.50 ms'),
    weekly.replace('6.50', '50%'),
    weekly.replace('Done (tasks)', 'Time (hours)'),
    weekly.replace('6.50', '1.00000000000000001'),
    weekly.replace('W2', 'W1'),
    weekly.replace('W2', '[W2](https://example.com)'),
    weekly.replace('6.50', '8 | 9'),
    weekly.replace('6.50', '9007199254740992'),
    weekly.replace('6.50', '1,24'),
    weekly.replace('6.50', '<b>6</b>'),
    weekly.split('\n').slice(0, 3).join('\n'),
    weekly + '\n' + Array.from({ length: 51 }, (_, i) => '| D' + i + ' | 2 | 3 |').join('\n'),
  ]) {
    const html = assistant(input + marker);
    assert.match(html, /<table>/, input);
    assert.match(html, /W1/);
    assert.doesNotMatch(html, /<svg|chart:line/);
  }
});

test('percentages and negative values are plotted without losing the original precision', () => {
  const html = assistant(
    '| 月份 | 变化 |\n|---|---|\n| 一月 | +2.5% |\n| 二月 | -1.20% |\n\n<!-- chart:bar -->',
  );
  assert.equal(html.match(/<rect /g)?.length, 2);
  assert.match(html, /aria-valuetext="月份 二月, 变化 -1.20%"/);
  assert.doesNotMatch(html, /NaN|Infinity|height="-/);
});

test('chart axes cover all values, keep bars anchored to zero and handle flat series', () => {
  for (const numbers of [
    [0, 0],
    [2, 2],
    [-8, -2],
    [-1, 3],
    [0.003, 0.004],
    [1031, 1032],
  ]) {
    const rows = numbers.map((number) => ({
      label: String(number),
      values: [{ text: String(number), number }],
    }));
    for (const kind of ['line', 'bar'] as const) {
      const { y, ticks } = chartScale(rows, kind);
      if (kind === 'bar') assert.ok(ticks.includes(0));
      assert.ok(ticks.length >= 2 && ticks.length <= 8);
      for (const value of numbers) assert.ok(y(value) >= 0 && y(value) <= 100);
      assert.ok(y(ticks[0]!) < y(ticks.at(-1)!));
    }
  }
});
