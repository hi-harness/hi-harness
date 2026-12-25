import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAntigravityLogin, loginCommand } from '../dist/install/antigravity-login.js';

async function fixture(t, responses, interactive = true) {
  const dir = await mkdtemp(join(tmpdir(), 'agy fixture-'));
  const file = join(dir, 'cli.cjs');
  await writeFile(
    file,
    `
    const fs = require('node:fs');
    const log = __filename + '.log';
    const calls = fs.existsSync(log) ? JSON.parse(fs.readFileSync(log)) : [];
    const [code, message] = ${JSON.stringify(responses)}[calls.length];
    calls.push(process.argv.slice(2));
    fs.writeFileSync(log, JSON.stringify(calls));
    console.error(message);
    process.exitCode = code;
  `,
  );
  const manager = createAntigravityLogin(
    async () => ({ command: process.execPath, args: [file] }),
    interactive,
  );
  t.after(async () => {
    await manager.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return { run: manager.run, calls: async () => JSON.parse(await readFile(file + '.log', 'utf8')) };
}

const missing = [1, "Error: not signed in; run 'antigravity login' to sign in"];
const ok = [0, 'sensitive account details'];
const check = ['login', '--status'];

test('login checks first, coalesces duplicate clicks and verifies the resulting credentials', async (t) => {
  const { run, calls } = await fixture(t, [missing, ok, ok, ok]);
  assert.deepEqual(await Promise.all([run('login'), run('login')]), [
    { state: 'signedIn' },
    { state: 'signedIn' },
  ]);
  assert.deepEqual(await calls(), [check, ['login'], check]);
  assert.deepEqual(await run('login'), { state: 'signedIn' });
  assert.deepEqual(await calls(), [check, ['login'], check, check]);
});

test('status distinguishes explicit authentication failures from transport and unknown errors', async (t) => {
  const { run } = await fixture(t, [
    missing,
    [1, 'Access token expired'],
    [1, 'network timeout: not signed in'],
    [1, 'service unavailable'],
    [1, 'unknown flag'],
    [2, 'authentication required'],
    ok,
  ]);
  for (const state of [
    'required',
    'required',
    'unverified',
    'unverified',
    'unverified',
    'unverified',
    'signedIn',
  ])
    assert.deepEqual(await run('check'), { state });
});

test('failed launch and uncertain recheck never imply success', async (t) => {
  const { run } = await fixture(t, [
    missing,
    [1, 'no browser'],
    missing,
    ok,
    [1, 'connection reset'],
  ]);
  assert.deepEqual(await run('login'), { state: 'failed' });
  assert.deepEqual(await run('login'), { state: 'unverified' });
});

test('remote host offers a quoted command and permits only status checks', async (t) => {
  const { run, calls } = await fixture(t, [missing], false);
  assert.deepEqual(await run('login'), { state: 'manual' });
  assert.deepEqual(await run('check'), { state: 'required' });
  assert.deepEqual(await calls(), [check]);
  assert.equal(
    loginCommand({ command: 'a b/agy', args: [] }),
    (process.platform === 'win32' ? '& ' : '') + "'a b/agy' acp --login",
  );
});

test('a login queued behind a check still starts once and other checks join it', async (t) => {
  const { run, calls } = await fixture(t, [missing, missing, ok, ok]);
  const results = await Promise.all([run('check'), run('login'), run('check'), run('login')]);
  assert.deepEqual(
    results.map((r) => r.state),
    ['required', 'signedIn', 'signedIn', 'signedIn'],
  );
  assert.deepEqual(await calls(), [check, check, ['login'], check]);
});

test('proxy, rate limit and mixed diagnostics never start login', async (t) => {
  const { run, calls } = await fixture(t, [
    [1, '407 Proxy Authentication Required'],
    [1, '429 Too Many Requests'],
    [1, 'not signed in\nTLS handshake failed'],
  ]);
  for (let i = 0; i < 3; i++) assert.deepEqual(await run('login'), { state: 'unverified' });
  assert.deepEqual(await calls(), [check, check, check]);
});

test('closing while discovering the CLI prevents new work', async () => {
  let discoveries = 0;
  const manager = createAntigravityLogin(async () => {
    discoveries++;
    return { command: process.execPath, args: ['-e', 'process.exit(0)', '--'] };
  }, true);
  const pending = manager.run('check');
  await manager.dispose();
  assert.deepEqual(await pending, { state: 'unverified' });
  assert.deepEqual(await manager.run('login'), { state: 'unverified' });
  assert.equal(discoveries, 1);
});
