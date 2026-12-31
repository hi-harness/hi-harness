import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, readFile, writeFile, stat, readdir, rm, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { distributionRoot } from '../../scripts/dev/distribution.mjs';

const execute = promisify(execFile);
const credential = 'synthetic-do-not-log';
const entry = join(distributionRoot, 'dist/runtime.js');

async function installation(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-setup-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const envFile = join(cwd, 'runtime.env');
  await writeFile(envFile, '');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('HH_')),
  );
  Object.assign(env, { HH_ENV_FILE: envFile, HOME: cwd, USERPROFILE: cwd, NODE_NO_WARNINGS: '1' });
  const run = async (args, overrides = {}) => {
    try {
      const result = await execute(process.execPath, [entry, ...args], {
        cwd,
        env: { ...env, ...overrides },
        timeout: 20000,
      });
      assert.ok(!(result.stdout + result.stderr).includes(credential));
      assert.equal(result.stderr, '');
      return args[0] === '--help' ? result.stdout : JSON.parse(result.stdout);
    } catch (error) {
      if (!Number.isInteger(error.code)) throw error;
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.ok(!error.stderr.includes(credential));
      throw new Error(error.stderr);
    }
  };
  return { cwd, envFile, run, env };
}

test('start with a private loopback configuration without opening storage or copying environment values', async (t) => {
  const { cwd, run } = await installation(t);
  assert.match(await run(['--help']), /hh-runtime check-config/);
  const init = await run(['init', '--directory', 'new home', '--port', '0'], {
    HH_API_TOKEN: credential,
    HH_PORT: '5000',
    HH_DATA_DIR: join(cwd, 'ignored'),
  });
  const file = join(cwd, 'new home', 'hh.json');
  assert.deepEqual(init, { created: true, config: file, host: '127.0.0.1', port: 0 });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    version: 1,
    gateway: { host: '127.0.0.1', port: 0 },
    storage: { dataRoot: './data' },
  });
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(cwd, 'new home'))).mode & 0o077, 0);
    assert.equal((await stat(file)).mode & 0o077, 0);
  }
  const check = await run(['check-config', '--config', file]);
  assert.equal(check.valid, true);
  assert.equal(check.configuredAccounts, 0);
  assert.equal(check.gateway.loopback, true);
  assert.equal(check.gateway.directAccessEnabled, false);
  assert.equal(check.gateway.port, 0);
  assert.equal(check.selectedBy, 'argument');
  assert.deepEqual(await readdir(join(cwd, 'new home')), ['hh.json']);
});

test('only one concurrent initializer succeeds and existing files or directory links are untouched', async (t) => {
  const { cwd, run } = await installation(t);
  const start = () => run(['init', '--directory', 'same']);
  const attempts = await Promise.allSettled([start(), start()]);
  assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
  assert.equal(attempts.find((a) => a.status === 'fulfilled').value.port, 4317);
  assert.match(attempts.find((a) => a.status === 'rejected').reason.message, /new name/);
  const file = join(cwd, 'same', 'hh.json');
  await writeFile(file, credential);
  await assert.rejects(start(), /new name/);
  assert.equal(await readFile(file, 'utf8'), credential);
  const target = join(cwd, 'target');
  await mkdir(target);
  await symlink(target, join(cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(run(['init', '--directory', 'linked']), /new name/);
  assert.deepEqual(await readdir(target), []);
});

test('check applies launch environment precedence without printing credentials, names or paths', async (t) => {
  const { cwd, envFile, run } = await installation(t);
  const selected = join(cwd, credential + '.json');
  const file = {
    version: 1,
    accounts: [{ accountId: credential, tenantId: 'tenant', token: credential }],
    gateway: { port: 4010 },
  };
  await writeFile(selected, JSON.stringify(file));
  await writeFile(envFile, 'HH_CONFIG=' + credential + '.json\nHH_PORT=4020\n');
  const config = await run(['check-config']);
  assert.equal(config.selectedBy, 'HH_CONFIG');
  assert.equal(config.gateway.port, 4020);
  assert.equal(config.configuredAccounts, 1);
  const explicit = await run(['check-config', '--config', selected], {
    HH_PORT: '4000',
    HH_CONFIG: 'missing.json',
    HH_API_TOKEN: credential,
    HH_DATA_DIR: join(cwd, credential),
  });
  assert.equal(explicit.gateway.port, 4000);
  assert.equal(explicit.selectedBy, 'argument');
  assert.equal(explicit.configuredAccounts, 1);
  assert.deepEqual(explicit.environmentSettings.sort(), ['HH_API_TOKEN', 'HH_DATA_DIR', 'HH_PORT']);
  await assert.rejects(stat(join(cwd, credential)), { code: 'ENOENT' });
  await assert.rejects(
    run(['check-config'], { HH_API_TOKEN: credential, HH_ACCOUNTS_JSON: credential }),
    /Choose one/,
  );
  await assert.rejects(run(['check-config'], { HH_PORT: credential }), /HH_PORT/);
});

test('an explicit check never silently accepts absent, broken or unsafe settings', async (t) => {
  const { cwd, run } = await installation(t);
  await assert.rejects(run(['check-config']), /Cannot read/);
  const path = join(cwd, 'hh.json');
  await writeFile(path, credential);
  await assert.rejects(run(['check-config']), /Invalid JSON/);
  await writeFile(path, JSON.stringify({ version: 1, gateway: { port: credential } }));
  await assert.rejects(run(['check-config']), /gateway/);
  await writeFile(
    path,
    JSON.stringify({ version: 1, gateway: { publicUrl: 'https://example.invalid/' + credential } }),
  );
  await assert.rejects(run(['check-config']), /exact HTTPS origin/);
  await writeFile(
    path,
    JSON.stringify({ version: 1, gateway: { publicUrl: 'https://example.invalid' } }),
  );
  await assert.rejects(run(['check-config']), /public Gateway/);
  const accounts = ['a', 'b'].map((accountId) => ({
    accountId,
    tenantId: 'test',
    token: credential + accountId,
  }));
  await writeFile(
    path,
    JSON.stringify({ version: 1, accounts, ingestionConfigPath: './missing.json' }),
  );
  await assert.rejects(run(['check-config']), /ingestionScope/);
  await writeFile(
    path,
    JSON.stringify({ version: 1, gateway: { directAccess: { enabled: true } } }),
  );
  const check = await run(['check-config']);
  assert.equal(check.selectedBy, 'working-directory');
  assert.equal(check.gateway.directAccessEnabled, true);
  await assert.rejects(
    run(['check-config'], { HH_ENV_FILE: join(cwd, credential) }),
    /HH_ENV_FILE/,
  );
  assert.deepEqual((await readdir(cwd)).sort(), ['hh.json', 'runtime.env']);
});

test('invalid or repeated options never create a directory or start a service', async (t) => {
  const { cwd, run } = await installation(t);
  for (const args of [
    ['init', '--directory', 'one', '--directory', 'two'],
    ['init', '--directory', 'one', '--port', '65536'],
    ['init', '--directory', 'one', '--port', '1e3'],
    ['--check-config'],
    ['init', '--directory', 'one', '--config', credential],
    ['init', '--token', credential],
    ['check-config', '--config', ''],
    ['start', '--port', '4000'],
    ['init'],
  ])
    await assert.rejects(run(args), /Invalid arguments/);
  assert.deepEqual(await readdir(cwd), ['runtime.env']);
});

test(
  'foreground start uses the selected file and releases its data directory on shutdown',
  { timeout: 90000 },
  async (t) => {
    const { cwd, run, env } = await installation(t);
    const created = await run(['init', '--directory', 'profile', '--port', '0']);
    const data = join(cwd, 'profile', 'data');
    for (let attempt = 0; attempt < 2; attempt++) {
      const child = fork(entry, ['start', '--config', created.config], {
        cwd,
        silent: true,
        execArgv: [],
        env: { ...env, HH_CONFIG: join(cwd, 'unused.json'), HH_API_TOKEN: credential },
      });
      const closed = once(child, 'exit');
      let logs = '';
      const collect = (data) => {
        logs = (logs + data.toString()).slice(-32768);
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      try {
        const deadline = Date.now() + 30000;
        while (
          !logs.includes('runtime_service.started') &&
          Date.now() < deadline &&
          child.exitCode === null
        )
          await delay(80);
        assert.equal(child.exitCode, null, 'Runtime exited before startup');
        assert.ok(logs.includes('runtime_service.started'), 'Runtime did not announce startup');
        const state = JSON.parse(await readFile(join(data, 'runtime-state.json'), 'utf8'));
        assert.equal(new URL(state.url).hostname, '127.0.0.1');
        const response = await fetch(new URL('/v1/me', state.url), {
          headers: { authorization: 'Bearer ' + credential },
          signal: AbortSignal.timeout(5000),
        });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).accountId, 'local-developer');
        if (process.platform === 'win32') child.disconnect();
        else child.kill('SIGTERM');
        const stop = setTimeout(() => child.kill('SIGKILL'), 10000);
        try {
          assert.deepEqual(await closed, [0, null]);
        } finally {
          clearTimeout(stop);
        }
        assert.ok(logs.includes('runtime_service.stopped'));
        assert.ok(!logs.includes(credential));
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
        await closed;
      }
    }
  },
);
