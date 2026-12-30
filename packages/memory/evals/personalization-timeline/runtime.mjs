import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { readConfig, startRuntimeService } from '../../../../apps/runtime-service/dist/index.js';
import { createChatClient, createGatewayClient } from '../../../client-sdk/dist/index.js';
import { localAgentDefinePlugin } from '../../../../plugins/agent-definitions/local/dist/index.js';
import { piInstallations } from '../../../../tests/fixtures/pi-cli.mjs';
import { testDirectory } from '../../../../tests/support/test-directory.mjs';

import { probe } from './cases.mjs';

export const profileId = 'pi';

const model = 'personalization-fixture';

export async function startReplay(t, complete) {
  const dataRoot = await testDirectory('personalization-timeline-');
  const runtimeConfigPath = join(dataRoot, 'runtime.json');
  const pluginCatalog = join(dataRoot, 'plugins.json');
  const installedPath = process.env.HH_PLUGIN_CATALOG;
  const { plugins } = JSON.parse(await readFile(installedPath, 'utf8'));
  const storage = plugins.find(({ manifest }) => manifest.id === 'storage-sqlite');
  assert.ok(storage, 'the built distribution must include storage-sqlite');
  await writeFile(
    pluginCatalog,
    JSON.stringify({
      version: 1,
      plugins: [{ ...storage, module: resolve(dirname(installedPath), storage.module) }],
    }),
  );
  await writeFile(
    runtimeConfigPath,
    JSON.stringify({ profiles: [{ kind: 'pi', profileId, cwd: dataRoot }] }),
  );

  const apiKey = randomUUID();
  const requests = [];
  const assessments = [];
  const provider = createServer(async (request, response) => {
    try {
      if (request.url !== '/v1/chat/completions') return response.writeHead(404).end();
      if (request.headers.authorization !== 'Bearer ' + apiKey)
        return response.writeHead(401).end();
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      requests.push(body);
      await complete(body, response);
    } catch (error) {
      t.diagnostic(String(error));
      response.writeHead(500).end();
    }
  });
  await new Promise((resolveListen) => provider.listen(0, '127.0.0.1', resolveListen));
  let service;
  const sweep = process.env.HH_MEMORY_SWEEP_SECONDS;
  const window = process.env.HH_MEMORY_SESSION_SECONDS;
  t.after(async () => {
    try {
      await service?.stop();
    } finally {
      if (sweep === undefined) delete process.env.HH_MEMORY_SWEEP_SECONDS;
      else process.env.HH_MEMORY_SWEEP_SECONDS = sweep;
      if (window === undefined) delete process.env.HH_MEMORY_SESSION_SECONDS;
      else process.env.HH_MEMORY_SESSION_SECONDS = window;
      provider.closeAllConnections();
      await new Promise((resolveClose) => provider.close(resolveClose));
    }
  });

  process.env.HH_MEMORY_SWEEP_SECONDS = '10';
  process.env.HH_MEMORY_SESSION_SECONDS = '60';
  const token = randomUUID();
  const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
  service = await startRuntimeService(
    readConfig(
      { HH_API_TOKEN: token },
      {
        version: 1,
        logLevel: 'silent',
        pluginCatalog,
        runtimeConfigPath,
        gateway: { host: '127.0.0.1', port: 0 },
        storage: { dataRoot },
        agent: { config: { workspaceRoot: join(dataRoot, 'agents') } },
        memory: { enabled: true, graph: { enabled: false } },
        models: {
          providers: { local: { protocol: 'chat-completions', model, baseUrl, apiKey } },
        },
      },
    ),
    {
      agentDefineProviders: [localAgentDefinePlugin],
      harnessInstallations: piInstallations,
      memoryReranker: {
        profile: model,
        async close() {},
        async assess(_context, { query, candidates }) {
          if (query === probe) {
            assessments.push(
              candidates.flatMap(({ snippets }) =>
                snippets.map(({ memoryId, content }) => ({ memoryId, content })),
              ),
            );
          }
          return candidates.map(({ id }) => ({ id, confidence: 0.95 }));
        },
      },
    },
  );
  const gateway = createGatewayClient({ baseUrl: service.url, token });
  const chat = createChatClient({
    request: (path, method = 'GET', body) => gateway.request(method, path, body),
  });
  await chat.saveMemoryGenerationConfig({
    model: null,
    direct: { model, endpoint: baseUrl + '/chat/completions', apiKey },
  });

  async function select(conversationId) {
    await chat.selectRuntime(conversationId, {
      profileId,
      model: { provider: 'hh-local', id: model },
      permission: 'ask',
    });
    return conversationId;
  }

  async function send(conversationId, text, key, timeout = 15_000) {
    const { messageId } = await chat.send(conversationId, text, key, {});
    const snapshot = await t.waitFor(
      async () => {
        const current = await chat.get(conversationId);
        assert.equal(current.turnMessageId, messageId);
        assert.ok(['succeeded', 'failed', 'cancelled', 'unknown_outcome'].includes(current.status));
        return current;
      },
      { timeout },
    );
    assert.equal(snapshot.status, 'succeeded', `${key}: ${JSON.stringify(snapshot.failureReason)}`);
    const run = await chat.run(conversationId, snapshot.runId);
    const reply = snapshot.messages.find(
      ({ role, runId }) => role === 'assistant' && runId === run.runId,
    );
    return { messageId, nativeSessionId: snapshot.nativeSessionId, run, reply: reply?.text };
  }

  return { chat, select, send, requests, assessments, service };
}

export async function waitForTeachingWindow() {
  // Session windows use wall-clock minute boundaries. Keep the four learning turns together.
  const elapsed = Date.now() % 60_000;
  if (elapsed) await delay(60_000 - elapsed);
}

// The storage transaction can commit before the managed profile file is published.
// During withdrawal even a stale file can have an empty profileEntries array.
export function projectionReady(previous, current, file, cleanText) {
  const state = (rows) => rows.map((r) => [r.memoryId, r.revision, r.review.promoted]);
  if (isDeepStrictEqual(state(current), state(previous))) return false;
  if (current.some((r) => r.global && !r.review.promoted)) return false;
  const residents = current.filter((r) => r.review.promoted).map((r) => r.memoryId);
  if (!residents.length) return file.text.trim() === cleanText.trim();
  return isDeepStrictEqual(
    residents.sort(),
    (file.profileEntries ?? []).map((item) => item.memoryId).sort(),
  );
}
