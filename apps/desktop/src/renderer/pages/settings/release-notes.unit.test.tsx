import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReleaseNotes } from './release-notes.js';

const notes = [
  '## Highlights',
  '',
  '- **Faster setup** with `hi harness`.',
  '- Read the [changelog](https://github.com/hi-harness/hi-harness/releases).',
  '- [Local file](/tmp/example)',
  '- ![Screenshot](https://example.com/screenshot.png)',
  '',
  '<script>alert(1)</script>',
].join('\n');

test('release notes render Markdown and safe web links', () => {
  const html = renderToStaticMarkup(<ReleaseNotes text={notes} />);
  assert.match(html, /<h2>Highlights<\/h2>/);
  assert.match(html, /<ul>[\s\S]*<li><strong>Faster setup<\/strong> with <code>hi harness<\/code>/);
  assert.match(html, /href="https:\/\/github\.com\/hi-harness\/hi-harness\/releases"/);
  assert.match(html, /Local file/);
  assert.match(html, /Screenshot/);
  assert.doesNotMatch(html, /<script|<img|href="\/tmp|\*\*Faster setup/);
});

test('the release notes tooltip formats Markdown with plain link labels', () => {
  const html = renderToStaticMarkup(<ReleaseNotes text={notes} preview />);
  assert.match(html, /<h2>Highlights<\/h2>/);
  assert.match(html, /changelog/);
  assert.doesNotMatch(html, /<a\b/);
});
