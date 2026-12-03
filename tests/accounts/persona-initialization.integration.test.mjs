import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createChatClient, createGatewayClient } from '../../packages/client-sdk/dist/index.js';
import {
  compileConversationContext,
  ensureMemory,
  readMemory,
  setCommunicationLanguage,
} from '../../packages/context/dist/index.js';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

test('a PA keeps its creation language across a display change before its persona is first opened', async (t) => {
  const root = await testDirectory('hh-persona-locale-');
  const device = join(root, '.runtime', 'desktop-environment.json');
  await mkdir(join(root, '.runtime'));
  const token = randomUUID();
  const config = readConfig(
    {},
    {
      version: 1,
      logLevel: 'silent',
      storage: { dataRoot: root },
      gateway: { port: 0 },
      accounts: [{ tenantId: 'test', accountId: 'owner', token }],
    },
    { cwd: root },
  );
  let service;
  async function open(locale) {
    await service?.stop();
    await writeFile(
      device,
      JSON.stringify({ operatingSystem: 'macOS', interfaceLanguage: locale }),
    );
    service = await startRuntimeService(config);
  }
  const client = (agentId) => {
    const gateway = createGatewayClient({ baseUrl: service.url, token, agentId });
    return createChatClient({
      request: (path, method = 'GET', body) => gateway.request(method, path, body),
    });
  };
  t.after(async () => service?.stop());
  await open('zh-CN');
  const original = await client().createAgent('First', 'first');
  await open('en');
  const first = client(original.agentId);
  const chinese = await first.memory('agent');
  assert.match(chinese.text, /^# 你是谁/);
  assert.match((await client().memory('agent')).text, /^# 你是谁/);
  const englishPA = await client().createAgent('Second', 'second');
  await open('zh-CN');
  const second = client(englishPA.agentId);
  const english = await second.memory('agent');
  assert.match(english.text, /^# Who You Are/);
  assert.equal(english.updatedAt, undefined);
  assert.equal((english.text.match(/^## /gm) ?? []).length, 7);
  assert.match(english.text, /draw a simple diagram/i);
  await second.saveMemory('agent', english.text + '\nUse a brief Spanish greeting.', english.text);
  await client(original.agentId).saveMemory('agent', '', chinese.text);
  await open('fr');
  assert.equal((await client(original.agentId).memory('agent')).text, '');
  assert.equal(
    (await client(englishPA.agentId).memory('agent')).text,
    english.text + '\nUse a brief Spanish greeting.',
  );
  const unknown = await client().createAgent('Third', 'third');
  assert.match((await client(unknown.agentId).memory('agent')).text, /^# Who You Are/);

  // The Windows WebView can change its preference while this same runtime is serving requests.
  await writeFile(device, JSON.stringify({ operatingSystem: 'Windows' }));
  const preference = join(root, 'desktop-language');
  await writeFile(preference, 'zh-CN');
  const beforeSwitch = await client().createAgent('Before switch', 'before-switch');
  await writeFile(preference, 'en');
  const retried = await client().createAgent('Before switch', 'before-switch');
  assert.equal(retried.agentId, beforeSwitch.agentId);
  assert.match((await client(retried.agentId).memory('agent')).text, /^# 你是谁/);
  const afterSwitch = await client().createAgent('After switch', 'after-switch');
  assert.match((await client(afterSwitch.agentId).memory('agent')).text, /^# Who You Are/);
});

test('Main and a preference set before first chat use the same initial persona as Settings', async () => {
  const scope = { tenantId: 'test', accountId: 'owner', agentId: 'pa' };
  const ctx = { scope, principalId: 'owner', requestId: 'test', traceId: 'test' };
  for (const language of ['zh-CN', 'en']) {
    const workspace = await testDirectory('hh-persona-compile-');
    const agent = { workspace, scope, name: 'Helper', initialDisplayLanguage: language };
    const expected = (await readMemory(agent, 'agent')).text;
    const path = join(workspace, 'AGENT.md');
    await assert.rejects(stat(path), { code: 'ENOENT' });
    const message = {
      role: 'user',
      messageId: 'm',
      seq: 1,
      text: 'Hello',
      createdAt: new Date().toISOString(),
    };
    const pack = await compileConversationContext(ctx, {
      agentDefinition: agent,
      conversation: { conversationId: 'main', purpose: 'main' },
      trigger: message,
      messages: [message],
    });
    assert.equal(await readFile(path, 'utf8'), expected);
    assert.ok(pack.instruction.includes(expected.trim()));
    const other = { ...agent, initialDisplayLanguage: language === 'en' ? 'zh-CN' : 'en' };
    assert.equal(await ensureMemory(other, 'agent'), expected);
    const fresh = { ...agent, workspace: await testDirectory('hh-persona-preference-') };
    await setCommunicationLanguage(fresh, 'French');
    const saved = await readFile(join(fresh.workspace, 'AGENT.md'), 'utf8');
    assert.ok(saved.endsWith(expected));
    assert.match(saved, /communication language in USER.md/);
  }
});
