import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { createPrivateTempDirectory } from '@hi-harness/fs';
import { readConfig, startRuntimeService } from '../../../apps/runtime-service/dist/index.js';
import { createChatClient, createGatewayClient } from '../../../packages/client-sdk/dist/index.js';
import { localAgentDefinePlugin } from '../../../plugins/agent-definitions/local/dist/index.js';
import {
  caseRevision,
  cases,
  captureReply,
  captureSearches,
  grade,
  summarize,
} from './main-fresh-event-cases.mjs';
import { startFixture } from './main-fresh-event-fixture.mjs';

async function writeCatalog(path) {
  const installedPath = process.env.HH_PLUGIN_CATALOG;
  assert.ok(installedPath, 'Load scripts/dev/distribution.mjs before running the eval');
  const installed = JSON.parse(await readFile(installedPath, 'utf8')).plugins;
  const plugins = ['storage-sqlite', 'webhook'].map((id) => {
    const plugin = installed.find(({ manifest }) => manifest.id === id);
    assert.ok(plugin, 'Missing installed plugin: ' + id);
    return { ...plugin, module: resolve(dirname(installedPath), plugin.module) };
  });
  await writeFile(path, JSON.stringify({ version: 1, plugins }));
}

async function ingest(gateway, messages) {
  const { connectionId } = await gateway.request('POST', '/v1/connections', {
    pluginId: 'webhook',
    applicationId: 'webhook',
    identity: { name: 'Release desk team chat' },
  });
  await gateway.request('POST', `/v1/connections/${connectionId}/start`, {});
  const { url } = await gateway.request('POST', `/v1/connections/${connectionId}/ingest-url`, {});
  const ids = [];
  for (const [index, text] of messages.entries()) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event_id: 'release-note-' + index, text }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200, 'Webhook delivery failed');
    const [receipt] = await response.json();
    assert.equal(receipt.status, 'persisted');
    const event = await gateway.request('GET', '/v1/events/' + receipt.eventId);
    assert.equal(event.evaluation, null, 'Expected a fresh event pending evaluation');
    ids.push(receipt.eventId);
  }
  return ids;
}

async function waitForTurn(gateway, turnId) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const { turns } = await gateway.snapshot();
    const turn = turns.find((item) => item.turnId === turnId);
    if (turn?.state === 'succeeded') return turn;
    if (['failed', 'cancelled', 'unknown_outcome', 'awaiting_approval'].includes(turn?.state))
      throw new Error(`Main turn ${turn.state}: ${turn.reason ?? 'no reason reported'}`);
    await delay(400);
  }
  throw new Error('Main turn did not finish within 120 seconds');
}

async function collectReply(gateway, chat, conversationId, runId) {
  // Main can use a separately queued, host-created Run to deliver the human reply.
  const { items } = await gateway.history(conversationId);
  const reminder = items.find((message) => message.replyToRunId === runId);
  let replyRunId;
  if (reminder) {
    const { turns } = await gateway.snapshot();
    const turn = turns.find(({ messageId }) => messageId === reminder.messageId);
    assert.ok(turn, 'Reply reminder has no queued turn');
    ({ runId: replyRunId } = await waitForTurn(gateway, turn.turnId));
  }
  const snapshot = await chat.get(conversationId);
  const runIds = [runId, replyRunId].filter(Boolean);
  return {
    ...captureReply(snapshot, runIds),
    ...(replyRunId ? { replyRunId } : {}),
    searches: runIds.flatMap((id) => captureSearches(snapshot.events, id)),
  };
}

async function runTrial(testCase, model, codex, useFixture) {
  const root = await createPrivateTempDirectory('hh-fresh-event-');
  let service;
  let fixture;
  let stage = 'start Runtime';
  try {
    const dataRoot = join(root, 'data');
    const cwd = join(root, 'workspace');
    const codexHome = join(root, 'codex');
    await Promise.all([mkdir(cwd), mkdir(codexHome)]);
    const runtimeConfigPath = join(root, 'runtime.json');
    const pluginCatalog = join(root, 'plugins.json');
    const profileId = 'codex';
    if (useFixture) fixture = await startFixture(testCase);
    await Promise.all([
      writeCatalog(pluginCatalog),
      writeFile(
        runtimeConfigPath,
        JSON.stringify({
          profiles: [
            {
              kind: 'codex',
              profileId,
              cwd,
              codexHome,
              ...(!fixture ? { reuseLocalCodexLogin: true } : {}),
              command: codex,
              model,
              sandbox: 'read-only',
              networkAccess: false,
            },
          ],
        }),
      ),
    ]);
    const token = randomUUID();
    service = await startRuntimeService(
      readConfig(
        { HH_API_TOKEN: token },
        {
          version: 1,
          logLevel: 'warn',
          pluginCatalog,
          runtimeConfigPath,
          gateway: { host: '127.0.0.1', port: 0 },
          storage: { dataRoot },
          agent: { config: { workspaceRoot: cwd } },
          memory: { enabled: true, graph: { enabled: false } },
          ...(fixture ? { models: { providers: { fixture: fixture.provider } } } : {}),
        },
      ),
      { agentDefineProviders: [localAgentDefinePlugin] },
    );
    const gateway = createGatewayClient({ baseUrl: service.url, token });
    const chat = createChatClient({
      request: (path, method = 'GET', body) => gateway.request(method, path, body),
    });
    stage = 'open Main';
    const { conversationId } = await chat.main(profileId);
    stage = 'select model';
    const available = (await chat.models(profileId)).filter((item) => item.available !== false);
    const selection = available.find(({ id }) => id === model);
    assert.ok(
      selection,
      `Model ${model} unavailable. Available: ${available.map(({ id }) => id).join(', ')}`,
    );
    await chat.selectRuntime(conversationId, {
      profileId,
      model: {
        id: selection.id,
        ...(selection.provider ? { provider: selection.provider } : {}),
      },
      permission: 'ask',
    });
    stage = 'ingest messages';
    const eventIds = await ingest(gateway, testCase.messages);
    // In the absent variant the search must surface the distractor that the model should rule out.
    const evidenceEventId = eventIds[0];
    stage = 'send question';
    const { turn } = await gateway.send(conversationId, testCase.question);
    stage = 'wait for turn';
    const { runId } = await waitForTurn(gateway, turn.turnId);
    assert.ok(runId, 'Completed Main turn has no run ID');
    stage = 'collect reply and trace';
    const reply = await collectReply(gateway, chat, conversationId, runId);
    return {
      status: 'completed',
      runId,
      ...reply,
      evidenceEventId,
      eventIds,
      verdict: grade(testCase, reply.answer, reply.searches, evidenceEventId),
    };
  } catch (error) {
    const detail = error.status ? `HTTP ${error.status} (${error.code})` : error.message;
    throw new Error(`${stage}: ${detail}`, { cause: error });
  } finally {
    try {
      await service?.stop();
    } finally {
      try {
        await fixture?.close();
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
      }
    }
  }
}

const { values } = parseArgs({
  options: {
    model: { type: 'string' },
    fixture: { type: 'boolean' },
    codex: { type: 'string', default: 'codex' },
    repeats: { type: 'string', default: '1' },
    case: { type: 'string' },
    report: { type: 'string' },
  },
});
assert.ok(
  Boolean(values.model) !== Boolean(values.fixture) && values.report,
  'Pass --model MODEL or --fixture, and --report NEW_FILE',
);
const model = values.fixture ? 'eval-fixture' : values.model;
assert.match(values.repeats, /^[1-9]\d?$/, '--repeats must be an integer between 1 and 99');
const selected = values.case ? cases.filter(({ id }) => id === values.case) : cases;
assert.ok(selected.length, 'Unknown case: ' + values.case);
const cliVersion = execFileSync(values.codex, ['--version'], { encoding: 'utf8' }).trim();
const productCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const trials = [];
for (let repetition = 1; repetition <= Number(values.repeats); repetition++) {
  for (const testCase of selected) {
    const trial = { id: testCase.id, kind: testCase.kind, repetition };
    const startedAt = Date.now();
    try {
      Object.assign(trial, await runTrial(testCase, model, values.codex, values.fixture));
    } catch (error) {
      Object.assign(trial, { status: 'error', error: error.message });
    }
    trial.durationMs = Date.now() - startedAt;
    trials.push(trial);
    console.log(trial.id, repetition, trial.error ?? (trial.verdict.pass ? 'pass' : 'fail'));
  }
}
const report = {
  caseRevision,
  productCommit,
  runtime: 'codex',
  cliVersion,
  mode: values.fixture ? 'fixture' : 'live',
  model,
  measuredAt: new Date().toISOString(),
  summary: summarize(trials),
  trials,
};
await writeFile(resolve(values.report), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(report.summary, null, 2));
if (trials.some((trial) => trial.status === 'error')) process.exitCode = 2;
else if (trials.some((trial) => !trial.verdict.pass)) process.exitCode = 1;
