import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';

test('quote anchors follow scrolling, reveal draft editors and resolve history selections', async (t) => {
  const chrome =
    process.env.CHROME_BIN ??
    (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : 'google-chrome');
  const dir = await mkdtemp(join(tmpdir(), 'hh-quote-anchors-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const { outputFiles } = await build({
    entryPoints: ['apps/desktop/dev/quote-anchors-acceptance.jsx'],
    bundle: true,
    format: 'esm',
    outfile: 'check.js',
    write: false,
    jsx: 'automatic',
    loader: { '.svg': 'dataurl' },
    define: {
      __HH_DEFAULT_PET__: await readFile('apps/desktop/public/hh-default-pet/pet.json', 'utf8'),
    },
  });
  // Real animation frames are needed for native scroll events and ResizeObserver.
  const result = Promise.withResolvers();
  const server = createServer((request, response) => {
    if (request.url === '/') {
      response.setHeader('Content-Type', 'text/html');
      response.end(`<!doctype html><link rel="stylesheet" href="/check.css">
        <div id="root"></div><script type="module">
        const report = body => fetch('/result', { method: 'POST', body });
        window.addEventListener('error', event => { if (event.error) report(String(event.error)) });
        import('/check.js').then(() => report('passed'), error => report(String(error)));
        </script>`);
    } else if (request.url === '/result' && request.method === 'POST') {
      let message = '';
      request.on('data', (chunk) => (message += chunk));
      request.on('end', () => {
        response.end();
        result.resolve(message);
      });
    } else if (request.url === '/check.js' || request.url === '/check.css') {
      response.setHeader(
        'Content-Type',
        request.url.endsWith('.js') ? 'text/javascript' : 'text/css',
      );
      response.end(outputFiles.find((file) => file.path.endsWith(request.url.slice(1))).contents);
    } else response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const browser = spawn(
    chrome,
    [
      '--headless',
      '--window-size=1080,760',
      '--disable-background-networking',
      '--no-first-run',
      '--user-data-dir=' + dir,
      'http://127.0.0.1:' + server.address().port,
    ],
    { stdio: 'ignore', timeout: 30000 },
  );
  const closed = once(browser, 'close');
  try {
    assert.equal(await Promise.race([closed, result.promise]), 'passed');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('Chrome is unavailable');
  } finally {
    if (browser.pid) {
      browser.kill();
      await closed;
    }
  }
});
