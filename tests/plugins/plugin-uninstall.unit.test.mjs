import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ApplicationError, pluginUninstallCommand } from '@hi-harness/contracts';
import { runPluginCommandFromChat } from '../../apps/runtime-service/dist/plugins/install-command.js';

const removed = {
  name: '@example/clock',
  version: '1.2.3',
  pluginId: 'clock',
  status: 'uninstalled',
  data: 'retained',
};

test('uninstall accepts only an exact command and unambiguous flags', () => {
  assert.deepEqual(pluginUninstallCommand('hh uninstall clock'), { target: 'clock' });
  assert.deepEqual(pluginUninstallCommand('hh uninstall @example/clock --purge --package'), {
    target: removed.name,
    by: 'package',
    purge: true,
  });
  for (const text of [
    '> hh uninstall clock --purge',
    'Explain hh uninstall clock',
    'hh uninstall clock\n--purge',
    'hh uninstall clock\nhh uninstall mail',
    'hh uninstall clock --id --package',
    'hh uninstall clock --id --id',
    'hh uninstall clock --purge --purge',
    'hh uninstall clock --force',
    'hh uninstall @example/clock --id',
    'hh uninstall clock@1.2.3 --package',
  ])
    assert.equal(pluginUninstallCommand(text), undefined, text);
});

test('hh uninstall forwards selectors and purge, reports the outcome and surfaces conflict guidance', async (t) => {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/plugins/uninstall')
      return res.writeHead(404).end('{}');
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    requests.push(input);
    if (input.target === 'shared')
      return res
        .writeHead(409)
        .end(
          JSON.stringify({ error: { code: 'conflict', message: 'Specify --id or --package.' } }),
        );
    res.end(JSON.stringify({ ...removed, data: input.purge ? 'purged' : 'retained' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const cli = fileURLToPath(new URL('../../packages/client-sdk/dist/cli.js', import.meta.url));
  const run = (...args) =>
    promisify(execFile)(process.execPath, [cli, 'uninstall', ...args], {
      env: {
        ...process.env,
        HH_URL: 'http://127.0.0.1:' + server.address().port,
        HH_API_TOKEN: 'fixture',
      },
    });
  assert.deepEqual(JSON.parse((await run('clock')).stdout), removed);
  assert.deepEqual(JSON.parse((await run(removed.name, '--package', '--purge')).stdout), {
    ...removed,
    data: 'purged',
  });
  await run('clock', '--id');
  await assert.rejects(run('shared'), /--id or --package.*409 conflict/);
  await assert.rejects(run('clock', '--id', '--package'), /Usage: hh uninstall/);
  assert.deepEqual(requests, [
    { target: 'clock' },
    { target: removed.name, by: 'package', purge: true },
    { target: 'clock', by: 'id' },
    { target: 'shared' },
  ]);
});

async function chat(text, language, uninstall, conversationId = 'main') {
  let reply;
  await runPluginCommandFromChat(
    {},
    { text, clientMessageId: 'request', conversationId },
    'uninstall',
    {
      main: async () => ({ conversationId: 'main' }),
      deliver: async () => ({ message: { messageId: 'message' } }),
      appendExternalMessage: async (_, message) => {
        reply = message.text;
      },
    },
    { uninstall },
    language,
  );
  return reply;
}

test('main chat passes only explicit uninstall options and reports retained or purged local data', async () => {
  const calls = [];
  const uninstall = async (_, target, options) => {
    calls.push({ target, ...options });
    return { ...removed, data: options.purge ? 'purged' : 'retained' };
  };
  assert.match(
    await chat('hh uninstall clock --id', 'en', uninstall),
    /Uninstalled .*local data was kept/,
  );
  assert.match(
    await chat('hh uninstall @example/clock --package --purge', 'zh-CN', uninstall),
    /已卸载.*已删除插件的本地数据/,
  );
  await assert.rejects(chat('hh uninstall clock --purge', 'en', uninstall, 'other'), {
    code: 'invalid_request',
  });
  await assert.rejects(chat('> hh uninstall clock --purge', 'en', uninstall), {
    code: 'invalid_request',
  });
  assert.deepEqual(calls, [
    { target: 'clock', by: 'id' },
    { target: removed.name, by: 'package', purge: true },
  ]);
});

test('chat asks for an explicit selector on ambiguity and still protects built-ins', async () => {
  const conflict = async () => {
    throw new ApplicationError('conflict', 'Ambiguous');
  };
  const builtin = async () => {
    throw new ApplicationError('forbidden', 'Built-in');
  };
  assert.match(await chat('hh uninstall shared --purge', 'en', conflict), /--id or --package/);
  assert.match(await chat('hh uninstall shared', 'zh-CN', conflict), /--id 或 --package/);
  assert.match(
    await chat('hh uninstall shared --id', 'en', builtin),
    /Built-in system plugins cannot be uninstalled/,
  );
});
