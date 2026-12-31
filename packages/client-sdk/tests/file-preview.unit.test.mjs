import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkedFilePreview,
  createChatClient,
  messageFileReference,
  reportShell,
  reportDocument,
} from '../dist/index.js';

test('message references are bound to their original position and never send a path', async () => {
  const message = { id: 'm', fileLinks: [{ name: 'a.md', offset: 21 }] };
  const ref = messageFileReference(message, '#hh-file-21');
  assert.equal(messageFileReference(message, '#hh-file-22'), undefined);
  const calls = [];
  const client = createChatClient({
    request: async (url, method, body) => {
      calls.push({ url, method, body });
      return url.endsWith('/download-file')
        ? { kind: 'download', name: 'a.md', base64: 'eA==', mimeType: 'text/markdown' }
        : {
            kind: 'unavailable',
            reasonCode: 'too_large',
            reason: '',
            actualBytes: 5242881,
            maxBytes: 5242880,
          };
    },
  });
  let downloading = false;
  const result = await client.readChatFile(
    'c',
    { ...ref, path: '/not/used' },
    { onAutoDownload: () => (downloading = true) },
  );
  assert.ok(downloading);
  assert.equal(result.kind, 'download');
  assert.deepEqual(
    calls,
    ['preview', 'download'].map((action) => ({
      url: '/v1/chat/conversations/c/' + action + '-file',
      method: 'POST',
      body: { messageId: 'm', offset: 21 },
    })),
  );
});

test('client counts UTF-8 and decoded bytes, including padding, before rendering or saving', () => {
  const MiB = 1024 * 1024;
  for (const kind of ['markdown', 'text', 'html']) {
    const content = 'é'.repeat((5 * MiB) / 2);
    assert.equal(checkedFilePreview({ kind, content }).kind, kind);
    assert.equal(checkedFilePreview({ kind, content: content + 'x' }).actualBytes, 5 * MiB + 1);
  }
  for (const length of [10 * MiB, 10 * MiB + 1]) {
    const data = Buffer.alloc(length);
    data.write('%PDF-');
    const base64 = data.toString('base64');
    for (const file of [
      { kind: 'pdf', mimeType: 'application/pdf', base64 },
      { kind: 'download', mimeType: 'application/zip', name: 'a.zip', base64 },
    ]) {
      const response = checkedFilePreview(file, { download: file.kind === 'download' });
      if (length === 10 * MiB) assert.equal(response.kind, file.kind);
      else
        assert.deepEqual(
          [response.reasonCode, response.actualBytes, response.maxBytes],
          ['too_large', length, 10 * MiB],
        );
    }
  }
  assert.throws(() => checkedFilePreview({ kind: 'image', mimeType: 'text/html', base64: 'YWJj' }));
  assert.throws(() => checkedFilePreview({ kind: 'image', mimeType: 'image/png', base64: '==!' }));
});

test('the report document is encapsulated even if the author closes the frame or changes CSP', () => {
  const author = '"></iframe><script>window.ran=true</script>';
  assert.equal(reportShell(author).match(/<iframe/g).length, 1);
  assert.equal(reportShell(author).match(/<\/iframe>/g).length, 1);
  assert.doesNotMatch(reportShell(author), /<script>window.ran/);
  const html = reportDocument(author);
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('window.ran'));
  for (const key of ['default', 'connect', 'object', 'frame'])
    assert.ok(html.includes(key + "-src 'none'"));
  for (const key of ['img', 'font', 'media']) assert.ok(html.includes(key + '-src data:'));
  assert.ok(html.includes("form-action 'none'"));
  assert.ok(html.includes("base-uri 'none'"));
});
