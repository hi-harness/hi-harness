import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { build } from 'esbuild';

const exec = promisify(execFile);
const chrome =
  process.env.CHROME_BIN ??
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : 'google-chrome');

test('inline goal details focus the heading and return focus to the selected row', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-goal-focus-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await build({
    entryPoints: ['apps/desktop/dev/goal-focus-acceptance.jsx'],
    bundle: true,
    format: 'iife',
    outfile: join(dir, 'check.js'),
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"development"',
    },
  });
  const page = join(dir, 'index.html');
  await writeFile(
    page,
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="check.css"><div id="root"></div><script>onerror = message => { document.body.textContent = message }; onunhandledrejection = e => { document.body.textContent = String(e.reason) }</script><script src="check.js"></script>',
  );
  try {
    const { stdout } = await exec(
      chrome,
      [
        '--headless',
        '--disable-gpu',
        '--window-size=640,720',
        '--disable-background-networking',
        '--no-first-run',
        '--allow-file-access-from-files',
        '--user-data-dir=' + join(dir, 'profile'),
        '--virtual-time-budget=12000',
        '--dump-dom',
        pathToFileURL(page).href,
      ],
      { timeout: 60000 },
    );
    assert.match(stdout, /data-verification="passed"/);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('Chrome is unavailable');
  }
});
