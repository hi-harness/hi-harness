import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { readConfig, startRuntimeService } from '../../../../apps/runtime-service/dist/index.js';
import { createChatClient, createGatewayClient } from '../../../client-sdk/dist/index.js';
import { localAgentDefinePlugin } from '../../../../plugins/agent-definitions/local/dist/index.js';
import { piInstallations } from '../../../../tests/fixtures/pi-cli.mjs';
import { testDirectory } from '../../../../tests/support/test-directory.mjs';
import { checkpoints, probe, readProbe, searchProbe, sources } from './cases.mjs';
import { messageText, organizerInput, scriptedCompletion } from './scripted-model.mjs';

const profileId = 'pi';
const model = 'personalization-fixture';
const pathFor = ({ memoryId }) => `local/generated:${memoryId}`;

async function startReplay(t) {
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

  const requests = [];
  const assessments = [];
  const provider = createServer(async (request, response) => {
    try {
      if (request.url !== '/v1/chat/completions') return response.writeHead(404).end();
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      requests.push(body);
      scriptedCompletion(body, response);
    } catch (error) {
      t.diagnostic(String(error));
      response.writeHead(500).end();
    }
  });
  await new Promise((resolveListen) => provider.listen(0, '127.0.0.1', resolveListen));
  t.after(async () => {
    try {
      await service?.stop();
    } finally {
      provider.closeAllConnections();
      await new Promise((resolveClose) => provider.close(resolveClose));
    }
  });

  process.env.HH_MEMORY_SWEEP_SECONDS = '10';
  process.env.HH_MEMORY_SESSION_SECONDS = '60';
  const token = 'personalization-fixture-token-'.repeat(2);
  const baseUrl = `http://127.0.0.1:${provider.address().port}/v1`;
  let service = await startRuntimeService(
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
          providers: { local: { protocol: 'chat-completions', model, baseUrl, apiKey: 'fixture' } },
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
    direct: { model, endpoint: baseUrl + '/chat/completions', apiKey: 'fixture' },
  });

  async function select(conversationId) {
    await chat.selectRuntime(conversationId, {
      profileId,
      model: { provider: 'hh-local', id: model },
      permission: 'ask',
    });
    return conversationId;
  }

  async function send(conversationId, text, key) {
    const { messageId } = await chat.send(conversationId, text, key, {});
    const snapshot = await t.waitFor(
      async () => {
        const current = await chat.get(conversationId);
        assert.equal(current.turnMessageId, messageId);
        assert.ok(['succeeded', 'failed', 'cancelled', 'unknown_outcome'].includes(current.status));
        return current;
      },
      { timeout: 15_000 },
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

function toolResult(requests, callId) {
  const last = requests
    .map(({ messages }) => messages.at(-1))
    .find((message) => message.role === 'tool' && message.tool_call_id === callId);
  assert.ok(last, `missing engine-visible result of ${callId}`);
  return JSON.parse(messageText(last).replace(/^Error: /u, ''));
}

test(
  'cross-session memory personalization timeline with scripted models',
  { timeout: 320_000 },
  async (t) => {
    const { chat, select, send, requests, assessments, service } = await startReplay(t);
    const main = await select((await chat.main(profileId)).conversationId);
    const teach = async (id) => send(main, sources[id], id);
    const entries = async () => (await chat.memoryEntries({ limit: 50 })).items;
    let learned;
    let corrected;
    let responsibility;
    const nativeSessions = new Set();
    function assertSourceBatch(turns) {
      const ids = turns.map(({ messageId }) => `message:${messageId}`);
      assert.ok(
        requests
          .map(organizerInput)
          .some((input) =>
            ids.every((id) =>
              input?.sessions.some(({ role, sourceId }) => role === 'user' && sourceId === id),
            ),
          ),
        'the organizer must see these direct user turns together',
      );
    }

    for (const step of checkpoints) {
      await t.test(step.id, async (t) => {
        // Each new assertion is processed by the normal background session window.
        if (step.id === 'learned') {
          const preference = await teach('preference');
          const owner = await teach('responsibility');
          const oneOff = await teach('oneOff');
          const attributed = await teach('attributed');
          nativeSessions.add(preference.nativeSessionId);
          await t.waitFor(
            async () => {
              const docs = await entries();
              learned = docs.find(({ title }) => title === 'Digest format');
              responsibility = docs.find(({ title }) => title === 'Field Support');
              assert.ok(
                learned?.global && responsibility?.global,
                'expected generated global records',
              );
              assert.deepEqual(learned.evidence, [
                { sourceId: `message:${preference.messageId}`, quote: sources.preference },
              ]);
              assert.deepEqual(responsibility.evidence, [
                { sourceId: `message:${owner.messageId}`, quote: sources.responsibility },
              ]);
              for (const { messageId } of [oneOff, attributed]) {
                assert.ok(
                  !docs.some((doc) =>
                    doc.evidence.some(({ sourceId }) => sourceId === `message:${messageId}`),
                  ),
                  'distractor became a scripted memory',
                );
              }
            },
            { timeout: 90_000, interval: 500 },
          );
          assertSourceBatch([preference, owner, oneOff, attributed]);
        }
        if (step.id === 'corrected') {
          const correction = await teach('correction');
          await t.waitFor(
            async () => {
              const docs = await entries();
              corrected = docs.find(({ content }) => content.includes('PARAGRAPH'));
              assert.ok(corrected?.global, 'expected a generated correction');
              assert.deepEqual(corrected.evidence, [
                { sourceId: `message:${correction.messageId}`, quote: sources.correction },
              ]);
              assert.ok(
                !docs.some(({ memoryId }) => memoryId === learned.memoryId),
                'stale record survived conflict removal',
              );
            },
            { timeout: 90_000, interval: 500 },
          );
          assertSourceBatch([correction]);
        }
        if (step.id === 'withdrawn') {
          const withdrawal = await teach('withdrawal');
          await t.waitFor(
            async () => {
              const docs = await entries();
              assert.ok(
                !docs.some(({ title }) => title === 'Digest format'),
                'forgotten record remains in the library',
              );
              assert.ok(
                docs.some(({ memoryId }) => memoryId === responsibility.memoryId),
                'forget removed unrelated responsibility',
              );
            },
            { timeout: 90_000, interval: 500 },
          );
          assertSourceBatch([withdrawal]);
        }

        const active =
          step.id === 'learned' ? learned : step.id === 'corrected' ? corrected : undefined;
        // The record transaction can commit before the USER.md projection finishes.
        await t.waitFor(
          async () => {
            const { text } = await chat.memory('user');
            if (step.id === 'learned') assert.ok(text.includes(step.format));
            if (step.owner === 'IRRIGATION') assert.ok(text.includes('IRRIGATION'));
            for (const tag of step.retired) assert.ok(!text.includes(tag));
          },
          { timeout: 20_000, interval: 200 },
        );
        const conversationId = await select(
          (await chat.createHistoryDraft(profileId, step.id)).conversationId,
        );
        assert.notEqual(conversationId, main);
        const from = requests.length;
        const beforeAssess = assessments.length;
        const { run, nativeSessionId, reply, messageId } = await send(
          conversationId,
          probe,
          'probe-' + step.id,
        );
        assert.ok(
          nativeSessionId && !nativeSessions.has(nativeSessionId),
          'probe must start a fresh native session',
        );
        nativeSessions.add(nativeSessionId);
        const modelRequest = requests
          .slice(from)
          .find(
            ({ stream, messages, tools }) =>
              stream &&
              tools?.some(({ function: fn }) => fn.name === 'memory_search_local') &&
              messages.at(-1)?.role === 'user' &&
              messageText(messages.at(-1)).includes(probe),
          );
        assert.ok(modelRequest, 'missing probe input at the Pi model boundary');
        const input = modelRequest.messages.map(messageText).join('\n');
        const profile = /<current_user_profile>([\s\S]*?)<\/current_user_profile>/u.exec(
          messageText(modelRequest.messages.at(-1)),
        )?.[1];
        const candidates = assessments.slice(beforeAssess).flat();
        const injected = run.recalledMemories ?? [];
        const recalled = injected.find(({ path }) => active && path === pathFor(active));

        t.diagnostic(
          JSON.stringify({
            case: step.id,
            conversationId,
            triggerMessageId: messageId,
            sessionId: run.sessionId,
            nativeSessionId,
            runId: run.runId,
            activeRecord: active && {
              memoryId: active.memoryId,
              revision: active.revision,
              sourceIds: active.evidence.map(({ sourceId }) => sourceId),
            },
            candidateIds: candidates.map(({ memoryId }) => memoryId),
            injectedPaths: injected.map(({ path }) => path),
            profileTags:
              profile?.match(/MATRIX|PARAGRAPH|IRRIGATION|BULLETS|CHECKLIST|EVENTS/gu) ?? [],
            reply,
          }),
        );

        for (const text of Object.values(sources))
          assert.ok(!input.includes(text), 'a raw teaching turn leaked into the probe');
        for (const tag of [...step.retired, 'BULLETS', 'CHECKLIST', 'EVENTS']) {
          assert.ok(!profile?.includes(tag), `unexpected profile tag ${tag}`);
          assert.ok(
            ![
              ...candidates.map(({ content }) => content),
              ...injected.map(({ excerpt }) => excerpt),
            ].some((content) => content.includes(tag)),
            `unexpected recalled tag ${tag}`,
          );
        }
        assert.equal(Boolean(profile?.includes('IRRIGATION')), step.owner === 'IRRIGATION');
        if (step.id === 'learned') {
          assert.ok(
            profile?.includes(step.format),
            'learned default missing from the profile input',
          );
        }
        if (active) {
          assert.ok(
            candidates.some(({ content }) => content === active.content),
            'current record missing from candidate assessment',
          );
          assert.ok(
            recalled?.excerpt.includes(step.format),
            'current record missing from the recorded recall',
          );
          assert.ok(
            input.includes(pathFor(active)),
            'recorded recall missing at the model boundary',
          );
        } else if (step.id === 'baseline') {
          assert.equal(candidates.length, 0);
          assert.equal(injected.length, 0);
        } else {
          assert.ok(candidates.every(({ memoryId }) => memoryId === pathFor(responsibility)));
          assert.ok(injected.every(({ path }) => path === pathFor(responsibility)));
        }
        assert.equal(reply, `FORMAT=${step.format} OWNER=${step.owner}`);

        // Explicit tool probes run after grading the unassisted reply.
        const search = await send(conversationId, searchProbe, 'search-' + step.id);
        const { items } = toolResult(requests.slice(from), 'digest-search');
        assert.deepEqual(
          items.map(({ memoryId, revision, readPath }) => ({ memoryId, revision, readPath })),
          active
            ? [{ memoryId: active.memoryId, revision: active.revision, readPath: pathFor(active) }]
            : [],
        );
        if (active) {
          const read = await send(conversationId, readProbe(items[0].readPath), 'read-' + step.id);
          const result = toolResult(requests.slice(from), 'digest-read');
          assert.equal(result.text, active.content);
          assert.equal(result.revision, active.revision);
          t.diagnostic(
            JSON.stringify({
              case: step.id,
              searchRunId: search.run.runId,
              readRunId: read.run.runId,
              readPath: items[0].readPath,
              revision: result.revision,
            }),
          );
        } else {
          t.diagnostic(
            JSON.stringify({ case: step.id, searchRunId: search.run.runId, matches: items.length }),
          );
        }

        if (step.id === 'withdrawn') {
          const stalePath = pathFor(corrected);
          const staleRead = await send(conversationId, readProbe(stalePath), 'read-withdrawn');
          assert.deepEqual(toolResult(requests.slice(from), 'digest-read'), {
            source: 'local',
            status: 'not_found',
            path: stalePath,
          });
          t.diagnostic(
            JSON.stringify({
              case: step.id,
              readRunId: staleRead.run.runId,
              stalePath,
              status: 'not_found',
            }),
          );
        }
      });
    }
    await t.waitFor(async () => assert.equal(await service.tryPauseForRestart(), true), {
      timeout: 10_000,
    });
  },
);
