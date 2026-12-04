import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { desktopAccounts } from '../../apps/desktop/dev/accounts.mjs';
import { waitForReady } from '../../apps/desktop/dev/windows-ready.mjs';
import { accountPipe } from '../../apps/desktop/native-windows/account-pipe.mjs';
import { storageDesktopRestartExitCode } from '../../apps/runtime-service/dist/launch/control.js';

test('the Windows ready waiter extends only the matching startup to a total of 600 seconds', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-windows-startup-progress-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let onAuth = () => {};
  const server = createServer((_, response) => {
    onAuth();
    response.end('{}');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const child = { pid: 7, exitCode: null, signalCode: null };
  const connection = { url: 'http://127.0.0.1:' + server.address().port, token: 'local' };
  const progress = { phase: 'copy', completed: 1, total: 3 };
  const startup = { nonce: 'current', hostPid: child.pid, workerPid: 8, migration: progress };
  const writeStartup = (fields = {}) =>
    writeFile(join(directory, 'desktop-startup.json'), JSON.stringify({ ...startup, ...fields }));
  await writeFile(
    join(directory, 'desktop-ready.json'),
    JSON.stringify({ nonce: 'current', hostPid: child.pid, config: connection }),
  );

  let millis = 0;
  let advance = 95_000;
  t.mock.method(performance, 'now', () => {
    const now = millis;
    millis += advance;
    return now;
  });
  await writeStartup({ nonce: 'stale' });
  await assert.rejects(waitForReady(directory, 'current', child, child.pid), /runtime_not_ready/);

  await writeStartup();
  millis = 0;
  advance = 0;
  const reported = [];
  assert.deepEqual(
    await waitForReady(directory, 'current', child, child.pid, false, (frame) => {
      reported.push(JSON.parse(frame));
      millis = 95_000;
    }),
    connection,
  );
  assert.deepEqual(reported, [progress]);
  millis = 0;
  await assert.rejects(
    waitForReady(directory, 'current', child, child.pid, false, () => {
      millis = 600_000;
    }),
    /runtime_migration_startup_timeout/,
  );
  millis = 0;
  onAuth = () => {
    millis = 600_500;
  };
  await assert.rejects(
    waitForReady(directory, 'current', child, child.pid, false, () => {
      millis = 599_900;
    }),
    /runtime_migration_startup_timeout/,
  );
});

test('the native development service keeps its scope when its port changes', () => {
  const service = (port, file, token) =>
    desktopAccounts({ url: 'http://127.0.0.1:' + port, token }, file, { persistentGateway: true })
      .serviceId;
  const first = service(4317, 'workspace', 'first-key');
  assert.equal(service(5678, 'workspace', 'first-key'), first);
  assert.notEqual(service(4317, 'other-workspace', 'first-key'), first);
  assert.notEqual(service(4317, 'workspace', 'second-key'), first);
});

test('the Windows storage pipe requires the owning host and current desktop identity', async (t) => {
  const hostKey = randomBytes(32).toString('hex');
  const storageGrant = randomBytes(32).toString('hex');
  const selected = JSON.stringify({
    token: randomBytes(32).toString('base64url'),
    agentId: 'default',
    local: false,
  });
  const headers = {
    host: 'hh-desktop.invalid',
    cookie: 'hh_desktop_session=' + Buffer.from(selected).toString('base64url'),
    'x-hh-host': hostKey,
    'x-hh-identity': createHash('sha256').update(selected).digest('hex'),
  };
  const runtimeCalls = [];
  const gateway = createServer((request, response) => {
    runtimeCalls.push(request.url);
    const allowed =
      request.headers.authorization === 'Bearer ' + storageGrant && !request.headers.origin;
    response.writeHead(allowed ? 200 : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ snapshot: { primaryStorageId: 'legacy' } }));
  }).listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => new Promise((resolve) => gateway.close(resolve)));
  const connection = { url: 'http://127.0.0.1:' + gateway.address().port, token: 'device' };
  for (const owned of [true, false]) {
    const pipe = accountPipe(connection, 'workspace', hostKey, {
      requiresLogin: true,
      ownsManagementTarget: owned,
      storageControlToken: storageGrant,
    });
    pipe.httpServer.listen(0, '127.0.0.1');
    await once(pipe.httpServer, 'listening');
    t.after(() => pipe.close());
    const url = 'http://127.0.0.1:' + pipe.httpServer.address().port + '/hh-host-storage/instances';
    const send = (overrides = {}) =>
      new Promise((resolve, reject) => {
        const call = request(
          url,
          { method: 'POST', headers: { ...headers, ...overrides } },
          (response) => {
            response.resume();
            response.on('end', () => resolve(response.statusCode));
          },
        );
        call.on('error', reject);
        call.end('{"action":"list"}');
      });
    assert.equal(await send({ 'x-hh-host': 'wrong-key' }), 403);
    assert.equal(await send({ 'x-hh-identity': 'old-identity' }), owned ? 409 : 404);
    assert.equal(await send(), owned ? 200 : 404);
  }
  assert.deepEqual(runtimeCalls, ['/_hh/runtime/storage-instances']);
});

const gate = resolve('apps/desktop/dev/windows-worker-gate.mjs');

test('Windows client bridge forwards Runtime, grouped task and Goal draft requests', async (t) => {
  const start = async (handler) => {
    const server = createServer(handler).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return 'http://127.0.0.1:' + server.address().port;
  };
  const gateway = await start((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ route: request.url, method: request.method }));
  });
  const accounts = desktopAccounts({ url: gateway, token: 'gateway' }, 'workspace', {
    requiresLogin: true,
  });
  const origin = await start((request, response) =>
    accounts.handler(
      () => origin,
      () => {},
      true,
    )(request, response, () => response.end()),
  );
  const identity = {
    token: randomBytes(32).toString('base64url'),
    agentId: 'default',
    local: false,
  };
  const json = JSON.stringify(identity);
  const headers = {
    cookie: 'hh_desktop_session=' + Buffer.from(json).toString('base64url'),
    'x-hh-identity': createHash('sha256').update(json).digest('hex'),
  };
  for (const [method, route] of [
    ['GET', '/v1/runtime-profiles?kind=codex&view=main'],
    ...['codex', 'pi', 'opencode', 'openclaw', 'claude-code'].map((kind) => [
      'GET',
      '/v1/runtime-profiles?kind=' + kind + '&view=selection',
    ]),
    ['GET', '/v1/harness-installations/codex?view=selected'],
    ['GET', '/v1/runtime-profiles?view=main&profileId=pi'],
    ['POST', '/v1/runtime-profiles/codex/default-connection'],
    ['GET', '/v1/tasks/counts'],
    ['GET', '/v1/tasks?limit=20&worker=agent&section=unfinished'],
    ['GET', '/v1/tasks?limit=20&worker=agent&section=done'],
    ['GET', '/v1/tasks?limit=20&worker=human&section=closed&cursor=page%3D'],
    ['GET', '/v1/tasks?limit=20&view=needs_me&section=unfinished'],
    ['GET', '/v1/tasks/task-id'],
    ['GET', '/v1/goals/goal-id/edit-draft'],
    ['POST', '/v1/goals/goal-id/attention'],
  ]) {
    const response = await fetch(origin + '/hh-api' + route, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify({ retry: true }) } : {}),
    });
    assert.equal(response.status, 200, route);
    assert.deepEqual(await response.json(), { route, method });
  }
  for (const route of [
    '/v1/runtime-profiles?profileId=pi',
    '/v1/tasks?limit=20&section=unknown',
    '/v1/tasks?limit=20&view=needs_me&worker=agent',
    '/v1/goals/goal-id/attention',
    '/v1/chat/conversations/chat-id/edit-draft',
    '/v1/chat/conversations/chat-id/attention',
  ]) {
    const rejected = await fetch(origin + '/hh-api' + route, { headers });
    assert.equal(rejected.status, 403, route);
  }
});
test(
  'installed Windows pipe accepts a public local name and survives worker restarts',
  {
    timeout: 20_000,
  },
  async (t) => {
    const directory = await mkdtemp(
      join(process.platform === 'win32' ? tmpdir() : '/tmp', 'hh-win-first-run-'),
    );
    const resources = join(directory, 'resources');
    const dist = join(resources, 'app', 'dist');
    await mkdir(dist, { recursive: true });
    await writeFile(
      join(dist, 'desktop.js'),
      `
    const { createServer } = require('node:http');
    const { writeFileSync } = require('node:fs');
    const { join } = require('node:path');
    const { createInterface } = require('node:readline');
    const [, , , data, , nonce] = process.argv;
    const operation = process.env.HH_STORAGE_STARTUP_OPERATION_ID;
    if (operation) {
      if (operation !== 'create.instance') throw new Error('unexpected startup operation');
      writeFileSync(join(data, 'desktop-startup.json'), JSON.stringify({
        nonce, hostPid: process.pid, workerPid: process.pid,
        migration: { phase: 'copy', completed: 1, total: 2 }
      }));
    }
    let displayName;
    const server = createServer(async (request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.headers.authorization !== 'Bearer persistent') {
        response.writeHead(401).end('{}');
      } else if (request.method === 'POST' && request.url === '/v1/auth/profile') {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        displayName = JSON.parse(Buffer.concat(chunks)).displayName;
        response.end('{}');
      } else {
        response.end(JSON.stringify({ account: { displayName } }));
      }
    });
    server.listen(0, '127.0.0.1', () => {
      writeFileSync(join(data, 'desktop-ready.json'), JSON.stringify({
        nonce, hostPid: process.pid, workerPid: process.pid, config: { url: 'http://127.0.0.1:' + server.address().port, token: 'persistent' }
      }));
    });
    const commands = createInterface({ input: process.stdin });
    commands.on('line', (line) => {
      const command = JSON.parse(line);
      if (command.kind === 'apply_codex_account') process.exit(76);
      if (command.kind === 'apply_embedding_settings') process.exit(77);
      if (command.kind === 'apply_storage_primary') process.exit(command.relaunchDesktop ? ${storageDesktopRestartExitCode} : 78);
    });
    commands.once('close', () => server.close());
  `,
    );
    const entry = resolve('apps/desktop/native-windows/installed-entry.mjs');
    const name = 'hh-' + randomBytes(16).toString('hex');
    const key = randomBytes(32).toString('hex');
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(gate).href, entry, directory, resources, name, 'public'],
      {
        cwd: directory,
        env: { ...process.env, HH_WINDOWS_PIPE_KEY: key },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    );
    const closed = once(child, 'close');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
      await rm(directory, { recursive: true, force: true });
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stdin.write(Buffer.from([1]));
    const first = (await lines.next()).value;
    assert.match(first, /^ready [a-f0-9]{64}$/);
    const pipe = '\\\\.\\pipe\\' + name;
    const callAccount = (action, { cookie, body } = {}) =>
      new Promise((resolve, reject) => {
        request(
          {
            socketPath: process.platform === 'win32' ? pipe : join(directory, pipe),
            path: '/hh-account/' + action,
            method: body ? 'POST' : 'GET',
            headers: {
              host: 'hh-desktop.invalid',
              'x-hh-host': key,
              ...(cookie ? { cookie } : {}),
              ...(body ? { 'content-type': 'application/json' } : {}),
            },
          },
          async (response) => {
            try {
              const chunks = [];
              for await (const chunk of response) chunks.push(chunk);
              resolve({
                status: response.statusCode,
                cookie: response.headers['set-cookie']?.[0].split(';')[0],
                body: JSON.parse(Buffer.concat(chunks)),
              });
            } catch (error) {
              reject(error);
            }
          },
        )
          .on('error', reject)
          .end(body && JSON.stringify(body));
      });
    assert.equal((await callAccount('session')).body.session, null);
    const local = await callAccount('local', { body: { displayName: '小海' } });
    assert.equal(local.status, 200);
    assert.ok(local.cookie);
    const localSession = await callAccount('session', { cookie: local.cookie });
    assert.equal(localSession.body.session.account.displayName, '小海');
    assert.equal(localSession.body.serviceId, first.slice(6));
    child.stdin.write('{"kind":"apply_codex_account"}\n');
    assert.equal((await lines.next()).value, 'codex-ready ' + first.slice(6));
    const resumed = await callAccount('session', { cookie: local.cookie });
    assert.equal(resumed.body.serviceId, localSession.body.serviceId);
    child.stdin.write('{"kind":"apply_embedding_settings"}\n');
    assert.equal((await lines.next()).value, 'embedding-ready ' + first.slice(6));
    child.stdin.write('{"kind":"apply_storage_primary"}\n');
    assert.equal((await lines.next()).value, 'storage-ready ' + first.slice(6));
    child.stdin.write(
      '{"kind":"apply_storage_primary","storageStartupOperationId":"create.instance"}\n',
    );
    assert.equal(
      (await lines.next()).value,
      'startup-migration {"phase":"copy","completed":1,"total":2}',
    );
    assert.equal((await lines.next()).value, 'storage-ready ' + first.slice(6));
    const beforeRelaunch = await readFile(join(directory, 'desktop-ready.json'), 'utf8');
    child.stdin.write(
      '{"kind":"apply_storage_primary","relaunchDesktop":true,"storageStartupOperationId":"create.instance"}\n',
    );
    assert.deepEqual(await closed, [storageDesktopRestartExitCode, null]);
    assert.equal(await readFile(join(directory, 'desktop-ready.json'), 'utf8'), beforeRelaunch);

    const replacement = spawn(
      process.execPath,
      ['--import', pathToFileURL(gate).href, entry, directory, resources, name, 'public'],
      {
        cwd: directory,
        env: {
          ...process.env,
          HH_WINDOWS_PIPE_KEY: key,
          HH_STORAGE_STARTUP_OPERATION_ID: 'create.instance',
        },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    );
    const replacementClosed = once(replacement, 'close');
    try {
      const startup = createInterface({ input: replacement.stdout })[Symbol.asyncIterator]();
      replacement.stdin.write(Buffer.from([1]));
      assert.equal(
        (await startup.next()).value,
        'startup-migration {"phase":"copy","completed":1,"total":2}',
      );
      assert.equal((await startup.next()).value, first);
      replacement.stdin.end();
      assert.deepEqual(await replacementClosed, [0, null]);
    } finally {
      if (replacement.exitCode === null && replacement.signalCode === null) replacement.kill();
      await replacementClosed;
    }
  },
);

test(
  'Windows host prepares a fresh private workspace and reopens it',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const scope = randomBytes(32).toString('hex');
    const expected = join(process.env.LOCALAPPDATA, 'hiharness-Development', 'workspaces', scope);
    t.after(() => rmdir(expected));
    const host = resolve(
      'apps/desktop/native-windows/HH.Desktop.Windows/bin/Release/net10.0-windows10.0.19041.0/win-x64/HH.Desktop.Windows.exe',
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal(
        execFileSync(host, ['--prepare-workspace', scope], { encoding: 'utf8' }).trimEnd(),
        expected,
      );
    }
  },
);

test('worker bootstrap only enters the application after assignment', async () => {
  for (const [input, expected] of [
    [[], false],
    [[0], false],
    [[1], true],
  ]) {
    const child = spawn(process.execPath, [
      '--import',
      pathToFileURL(gate).href,
      '-e',
      [
        "const { Worker } = require('node:worker_threads');",
        'const worker = new Worker(' +
          JSON.stringify("require('node:worker_threads').parentPort.postMessage('started')") +
          ', { eval: true });',
        'worker.once("message", (value) => process.stdout.write(value));',
      ].join('\n'),
    ]);
    const closed = once(child, 'close');
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.resume();
    child.stdin.end(Buffer.from(input));
    const [code] = await closed;
    assert.equal(code === 0, expected);
    assert.equal(stdout, expected ? 'started' : '');
  }
});

test(
  'Windows Job reaps a descendant after worker exit and preserves its exit code',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-job-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const entry = join(dir, 'worker.mjs');
    await writeFile(
      entry,
      `
    import { execFileSync, spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const descendant = spawn(process.execPath, ['-e','setInterval(() => {}, 1000)'], {stdio:'ignore'});
    descendant.unref();
    writeFileSync(join(process.argv[3], 'descendant'), String(descendant.pid));
    process.stdin.resume();
    process.stdin.once('end', () => process.exit(76));
  `,
    );
    const project = resolve('apps/desktop/native-windows/HH.Desktop.Windows');
    const child = spawn(
      join(project, 'bin/Release/net10.0-windows10.0.19041.0/win-x64/HH.Desktop.Windows.exe'),
      ['--dev-worker', process.execPath, gate, entry, dir, dir, 'test'],
      { stdio: ['pipe', 'ignore', 'inherit'] },
    );
    const closed = once(child, 'close');
    try {
      let pid;
      for (let i = 0; i < 150 && child.exitCode === null; i++) {
        const value = await readFile(join(dir, 'descendant'), 'utf8').catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (value) {
          pid = Number(value);
          break;
        }
        await delay(100);
      }
      assert.ok(pid, 'worker did not create its descendant');
      child.stdin.end();
      assert.equal((await closed)[0], 76);
      for (let i = 0; i < 50; i++) {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if (error.code === 'ESRCH') return;
          throw error;
        }
        await delay(100);
      }
      assert.fail('owned descendant is still running');
    } finally {
      child.stdin.end();
      if (child.exitCode === null) child.kill();
    }
  },
);

test(
  'managed model secrets use DPAPI, remain scoped and detect unreadable ciphertext',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const { createRuntimeSecretStore } = await import('../../packages/credentials/dist/index.js');
    const dir = await mkdtemp(join(tmpdir(), 'hh-dpapi-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const project = resolve('apps/desktop/native-windows/HH.Desktop.Windows');
    const prior = process.env.HH_WINDOWS_SECRET_HELPER;
    process.env.HH_WINDOWS_SECRET_HELPER = join(
      project,
      'bin/Release/net10.0-windows10.0.19041.0/win-x64/HH.Desktop.Windows.exe',
    );
    t.after(() => {
      if (prior === undefined) delete process.env.HH_WINDOWS_SECRET_HELPER;
      else process.env.HH_WINDOWS_SECRET_HELPER = prior;
    });
    const file = join(dir, 'secrets.json');
    const store = createRuntimeSecretStore(file);
    await writeFile(file, JSON.stringify({ legacy: 'prior-value' }));
    assert.equal(await store.read('legacy'), 'prior-value');
    await store.write('legacy', '新密钥-fixture');
    const raw = await readFile(file, 'utf8');
    assert.ok(!raw.includes('新密钥-fixture'));
    assert.equal(await createRuntimeSecretStore(file).read('legacy'), '新密钥-fixture');
    await writeFile(file, JSON.stringify({ another: JSON.parse(raw).legacy }));
    await assert.rejects(store.read('another'), /windows_credential_unavailable/);
    await store.delete('another');
    assert.equal(await store.read('another'), null);
  },
);

test(
  'Windows client bridge authenticates with a standalone descriptor and never starts a Runtime',
  { timeout: 15000 },
  async (t) => {
    const { createServer, request } = await import('node:http');
    const { createHash } = await import('node:crypto');
    const dir = await mkdtemp(
      join(process.platform === 'win32' ? tmpdir() : '/tmp', 'hh-portable-'),
    );
    t.after(() => rm(dir, { recursive: true, force: true }));
    const token = randomBytes(32).toString('hex');
    const service = createServer((req, res) => {
      assert.equal(req.url, '/v1/auth/session?verifyProvider=1');
      assert.equal(req.headers.authorization, 'Bearer ' + token);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ account: { accountId: 'remote' } }));
    });
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    t.after(() => service.close());
    const bytes = JSON.stringify({ url: 'http://127.0.0.1:' + service.address().port, token });
    const file = join(dir, 'connection.json');
    await writeFile(file, bytes);
    const name = 'hh-' + randomBytes(16).toString('hex');
    const key = randomBytes(32).toString('hex');
    const child = spawn(
      process.execPath,
      [
        resolve('apps/desktop/native-windows/client-entry.mjs'),
        dir,
        name,
        file,
        createHash('sha256').update(bytes).digest('hex'),
      ],
      {
        cwd: dir,
        env: { ...process.env, HH_WINDOWS_PIPE_KEY: key },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    t.after(() => child.kill());
    const exit = once(child, 'exit');
    const [line] = await Promise.race([
      once(createInterface({ input: child.stdout }), 'line'),
      exit.then(() => {
        throw new Error('bridge exited before ready');
      }),
    ]);
    assert.match(line, /^ready [a-f0-9]{64}$/);
    const pipe = '\\\\.\\pipe\\' + name;
    const body = await new Promise((resolve, reject) => {
      request(
        {
          socketPath: process.platform === 'win32' ? pipe : join(dir, pipe),
          path: '/hh-account/session',
          headers: { host: 'hh-desktop.invalid', 'x-hh-host': key },
        },
        async (res) => {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        },
      )
        .on('error', reject)
        .end();
    });
    assert.equal(body.session.account.accountId, 'remote');
    child.stdin.end();
    assert.equal((await exit)[0], 0);
    assert.equal(service.listening, true);
  },
);
