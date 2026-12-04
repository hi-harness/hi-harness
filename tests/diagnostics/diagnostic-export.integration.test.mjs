import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import test from 'node:test';
import {
  openSqliteStorage,
  attachModelUsageSqlite,
  attachPromptCaptureSqlite,
} from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';
import { createDiagnosticService } from '../../packages/diagnostics/dist/index.js';
import { createDiagnosticQueries } from '../../packages/storage/dist/extension-storage.js';
import { createPluginHost } from '../../packages/plugin-sdk/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';

import { ApplicationError } from '../../packages/contracts/dist/index.js';
import { setTimeout as delay } from 'node:timers/promises';

const { unzipSync, strFromU8 } = createRequire(
  new URL('../../packages/diagnostics/package.json', import.meta.url),
)('fflate');
const context = {
  scope: { tenantId: 'test', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'diagnostic-test',
  traceId: 'diagnostic-test',
};
const range = { from: '2026-11-05T11:14:00+08:00', to: '2026-11-05T11:16:00+08:00' };
const at = '2026-11-05T03:14:39.000Z';
const earlier = '2026-11-04T03:14:39.000Z';
const hash = (s) => createHash('sha256').update(s).digest('hex');
const source = (id, time = at) => ({
  event: {
    request_id: id,
    timestamp: time,
    client: { os: 'macos', app: 'test', detail: {} },
    body: { text: 'Synthetic message ' + id },
  },
  receive_timestamp: time,
});
const detail = (id, start, end, sourceId) => ({
  run: {
    runId: id,
    conversationId: 'main',
    sessionId: id,
    status: 'failed',
    startedAt: start,
    endedAt: end,
    trigger: sourceId
      ? { kind: 'event', sourceId, summary: 'Synthetic handoff' }
      : { kind: 'human', messageId: 'human' },
    messages: [{ content: [{ type: 'text', text: 'Tool failed' }] }],
  },
  session: {
    sessionId: id,
    profileId: 'test',
    kind: 'codex',
    nativeSessionId: id,
    createdAt: start,
  },
  events: [{ type: 'run.failed', message: 'synthetic failure', at: end }],
});
function decode(result) {
  const bytes = Buffer.from(result.archiveBase64, 'base64');
  assert.equal(result.bytes, bytes.length);
  const files = Object.fromEntries(
    Object.entries(unzipSync(bytes)).map(([name, data]) => [name, strFromU8(data)]),
  );
  assert.deepEqual(Object.keys(files).sort(), [
    'decisions.jsonl',
    'executions.jsonl',
    'manifest.json',
    'runtime.log',
  ]);
  const lines = (name) =>
    files[name].trim() ? files[name].trim().split('\n').map(JSON.parse) : [];
  return {
    files,
    decisions: lines('decisions.jsonl'),
    executions: lines('executions.jsonl'),
    manifest: JSON.parse(files['manifest.json']),
  };
}
async function recordLocalObservation(storage) {
  await attachModelUsageSqlite(storage).upsert(context, {
    id: 'local-model-observation',
    source: 'user',
    scenario: 'main_chat',
    sessionId: 'run',
    title: 'local-model-observation',
    occurredAt: at,
    sequence: 1,
    usage: { inputTokens: 12, outputTokens: 2 },
  });
}
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hh-diagnostic-'));
  const storage = await openSqliteStorage({ dataRoot: dir });
  t.after(async () => {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  const put = (collection, id, value, ctx = context) =>
    storage.transaction(ctx, (tx) => tx.put(collection, { id, expectedRevision: null, value }));
  return { dir, storage, put };
}

test('ZIP retains per-target judgment, exact handoff, failed execution and only selected scope/time', async (t) => {
  const { dir, storage, put } = await setup(t);
  const received = source('watched-person');
  const batch = {
    batch_id: 'judgment',
    events: ['record', 'do'].map((tag, i) => ({
      ...received,
      decision_result: {
        tag,
        target: { type: i ? 'main_session' : 'goal_session', id: i ? 'main' : 'watch-person' },
      },
    })),
  };
  await put('events', hash('watched-person'), {
    eventId: hash('watched-person'),
    received,
    evaluation: { batchId: 'judgment', decisions: batch.events.map((e) => e.decision_result) },
  });
  await put('event_batches', 'judgment', {
    input: {
      events: [received],
      routing_rules: [{ description: '关注子城', token: 'secret-input-credential' }],
    },
    result: batch,
    evaluatedAt: at,
  });
  await put('event_deliveries', 'handoff', {
    deliveryId: 'handoff',
    parentBatchId: 'judgment',
    target: batch.events[1].decision_result.target,
    summary: 'Main do',
    batch: { batch_id: 'handoff', events: [batch.events[1]] },
  });
  await put(
    'conversation-run-details',
    'run',
    detail('run', at, '2026-11-05T03:20:00.000Z', 'handoff'),
  );
  const orphan = detail('unrelated-run', at, at, null);
  orphan.run.conversationId = 'orphaned-conversation';
  await put('conversation-run-details', orphan.run.runId, orphan);
  const runOnly = detail('run-only', at, at, null);
  runOnly.run.conversationId = 'run-only-view';
  await put('conversation-run-details', runOnly.run.runId, runOnly);
  await put('conversation-views', 'run-only-view', {
    conversationId: 'run-only-view',
    title: 'Execution-only conversation',
  });
  await put('conversation-executions', 'run', {
    run: { state: 'failed', error: { code: 'runtime_failed' } },
    credential: 'ledger-credential',
  });
  await put('conversation-views', 'main', { conversationId: 'main', title: '主聊' });
  await put('conversation-views', 'unused', {
    conversationId: 'unused',
    title: 'unrelated conversation',
  });
  await put('conversation-messages', 'queued', {
    messageId: 'queued',
    conversationId: 'main',
    createdAt: at,
    sourceRef: 'event:handoff',
    text: 'Queued event',
  });
  await put('conversation-messages', 'old', {
    messageId: 'old',
    conversationId: 'unused',
    createdAt: earlier,
    text: 'unrelated message',
  });
  await put('conversation-work', 'queued', {
    view: { messageId: 'queued', conversationId: 'main', runId: 'run', updatedAt: at },
    phase: 'failed',
    request: { token: 'excluded-config' },
  });
  await put('events', hash('irrelevant'), {
    eventId: hash('irrelevant'),
    received: source('irrelevant', earlier),
  });
  for (const scope of [
    { ...context.scope, accountId: 'bob' },
    { ...context.scope, agentId: 'other' },
  ])
    await put(
      'events',
      hash('private-other-scope'),
      { eventId: hash('private-other-scope'), received: source('private-other-scope') },
      { ...context, scope },
    );
  const logPath = join(dir, 'runtime.log');
  const errorLog = `[${at}][ERROR][test][${JSON.stringify({ message: 'token: "[REDACTED]"', detail: 'token=log-credential' })}]\r\n    at retained-stack\n`;
  await writeFile(
    logPath,
    `orphan line\n[${earlier}][INFO][test][old log]\n${errorLog}[2026-11-05T03:30:00.000Z][INFO][test][later log]\n`,
  );
  await recordLocalObservation(storage);
  const before = await storage.transaction(context, (tx) => tx.list('events', { limit: 100 }));
  const exported = await createDiagnosticService({
    storage,
    logPath,
    build: { version: 'test', token: 'synthetic-build-value' },
    decisionProvider: 'synthetic',
  }).export(context, range);
  assert.deepEqual(exported.warningCodes, ['runtime_logs_missing_timestamps']);
  const result = decode(exported);
  assert.deepEqual(
    result.decisions
      .filter((r) => r.collection === 'event_batches')[0]
      .value.result.events.map((e) => e.decision_result.tag),
    ['record', 'do'],
  );
  assert.equal(
    result.executions.find((r) => r.id === 'run' && r.collection === 'conversation-run-details')
      .value.run.status,
    'failed',
  );
  assert.equal(
    result.executions.find((r) => r.collection === 'conversation-messages').value.text,
    'Queued event',
  );
  assert.equal(
    result.executions.find((r) => r.collection === 'conversation-work').value.phase,
    'failed',
  );
  assert.equal(result.executions.find((r) => r.collection === 'conversation-views').id, 'main');
  assert.ok(
    result.executions.some(
      (r) => r.collection === 'conversation-views' && r.id === 'run-only-view',
    ),
  );
  assert.equal(result.manifest.range.from, '2026-11-05T03:14:00.000Z');
  assert.equal(result.manifest.warnings.length, 1);
  assert.equal(result.files['runtime.log'], errorLog);
  assert.equal(result.manifest.currentBuild.token, 'synthetic-build-value');
  assert.equal(
    result.decisions.find((r) => r.collection === 'event_batches').value.input.routing_rules[0]
      .token,
    'secret-input-credential',
  );
  assert.equal(
    result.executions.find((r) => r.collection === 'conversation-executions').value.credential,
    'ledger-credential',
  );
  assert.doesNotMatch(
    JSON.stringify(result.files),
    /excluded-config|irrelevant|private-other-scope|unrelated|old log|later log|local-model-observation/,
  );
  assert.deepEqual(
    await storage.transaction(context, (tx) => tx.list('events', { limit: 100 })),
    before,
    'export is read-only',
  );
});

test('a scoped diagnostic scan keeps a single snapshot and releases it on error or cancellation', async (t) => {
  const { storage, put } = await setup(t);
  const event = { eventId: 'first-event', received: source('first-event') };
  await put('events', 'first-event', event);
  const diagnostics = createDiagnosticQueries(storage);
  const controller = new AbortController();
  const rows = [];
  let queued;
  const counts = await diagnostics.scan(context, range, async (row) => {
    rows.push(row.id);
    queued ??= put('events', 'second-event', { ...event, eventId: 'second-event' });
  });
  await queued;
  assert.deepEqual(rows, ['first-event']);
  assert.deepEqual(counts, { decisions: 1, executions: 0 });

  const failure = new Error('consumer failed');
  await assert.rejects(
    diagnostics.scan(context, range, async () => {
      throw failure;
    }),
    (error) => error === failure,
  );
  let emitted = 0;
  await assert.rejects(
    diagnostics.scan(
      context,
      range,
      async () => {
        emitted++;
        controller.abort();
      },
      controller.signal,
    ),
    { name: 'AbortError' },
  );
  assert.equal(emitted, 1);
  await put('events', 'after-cancel', { ...event, eventId: 'after-cancel' });
  assert.deepEqual(await diagnostics.scan(context, range, async () => {}), {
    decisions: 3,
    executions: 0,
  });
});

test('diagnostic archive respects active Storage read hooks', async (t) => {
  const { storage, put } = await setup(t);
  await put('events', 'visible', { eventId: 'visible', received: source('visible') });
  await put('events', 'hidden', { eventId: 'hidden', received: source('hidden') });
  const host = createPluginHost({ storage, pushMessage: async () => {} });
  t.after(() => host.close());
  host.register({
    definition: {
      manifest: {
        id: 'diagnostic-visibility',
        kind: 'extension',
        version: '1.0.0',
        contractVersion: 1,
        implementation: 'implemented',
        capabilities: ['storage:intercept'],
      },
      async create(plugin) {
        plugin.storage.intercept({
          collections: ['events'],
          async afterRead({ record }) {
            return record?.id === 'hidden' ? null : (record?.value ?? null);
          },
        });
      },
    },
    grants: ['storage:intercept'],
    storageCollections: ['events'],
  });
  await host.enable(context, 'diagnostic-visibility');
  const { decisions, manifest } = decode(
    await createDiagnosticService({ storage: host.wrapStorage(storage) }).export(context, range),
  );
  assert.deepEqual(
    decisions.map(({ id }) => id),
    ['visible'],
  );
  assert.equal(manifest.counts.decisionRecords, 1);
});

test(
  'a disconnected export cancels the running scan and frees the diagnostic slot',
  { timeout: 10_000 },
  async (t) => {
    const { storage, put } = await setup(t);
    await put('events', 'exported', { eventId: 'exported', received: source('exported') });
    const scanning = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    let waitForDisconnect = true;
    const diagnostics = createDiagnosticService({
      storage: {
        ...storage,
        transaction: (context, operation) =>
          storage.transaction(context, (tx) =>
            operation({
              ...tx,
              async *diagnosticRows(collection, range, signal) {
                for await (const row of tx.diagnosticRows(collection, range, signal)) {
                  if (waitForDisconnect) {
                    waitForDisconnect = false;
                    scanning.resolve();
                    if (signal && !signal.aborted) await once(signal, 'abort');
                    signal?.throwIfAborted();
                  }
                  yield row;
                }
              },
            }),
          ),
      },
    });
    const token = 'diagnostics-test-token-'.padEnd(40, 'x');
    const gateway = await startGateway(
      { host: '127.0.0.1', port: 0 },
      {
        token,
        context,
        diagnostics: {
          ...diagnostics,
          async export(...args) {
            try {
              return await diagnostics.export(...args);
            } finally {
              stopped.resolve();
            }
          },
        },
      },
    );
    const abort = new AbortController();
    t.after(async () => {
      abort.abort();
      await gateway.close();
    });
    const response = fetch(gateway.url + '/v1/diagnostics/export', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(range),
      signal: abort.signal,
    });
    const rejected = assert.rejects(response, { name: 'AbortError' });
    try {
      await Promise.race([
        scanning.promise,
        response.then(() => assert.fail('The response finished before the scan started')),
      ]);
    } finally {
      abort.abort();
    }
    await rejected;
    await stopped.promise;
    assert.equal(decode(await diagnostics.export(context, range)).decisions.length, 1);
  },
);

async function waitUpload(service, ctx = context) {
  for (let i = 0; i < 1000; i++) {
    const current = service.status(ctx).upload;
    if (current && ['succeeded', 'failed'].includes(current.state)) return current;
    await delay(10);
  }
  throw new Error('Upload did not finish');
}

test('upload failures do not retry or expose signed URLs; the task slot is released', async (t) => {
  const { storage } = await setup(t);
  let attempts = 0;
  const service = createDiagnosticService({
    storage,
    upload: async () => {
      attempts++;
      throw new ApplicationError(
        'unknown_outcome',
        'https://example.invalid/?secret=must-not-leak',
      );
    },
  });
  service.startUpload(context, range);
  const result = await waitUpload(service);
  assert.equal(result.error, 'unknown_outcome');
  assert.equal(attempts, 1);
  assert.doesNotMatch(JSON.stringify(result), /must-not-leak/);
  await service.export(context, range);
});

test('without an upload adapter, feedback cannot start and local export remains available', async (t) => {
  const { storage } = await setup(t);
  const service = createDiagnosticService({ storage });
  assert.throws(() => service.startUpload(context, range), { code: 'unavailable' });
  assert.deepEqual(service.status(context), { available: false, upload: null });
  decode(await service.export(context, range));
});

test('feedback uploads the diagnostic archive with local Prompt capture enabled', async (t) => {
  const { dir, storage, put } = await setup(t);
  const eventId = hash('feedback-event');
  const received = source('feedback-event');
  await put('events', eventId, { eventId, received });
  const run = detail('feedback-run', at, at, eventId);
  const view = { conversationId: 'main', title: 'Main chat' };
  await put('conversation-views', 'main', view);
  await put('conversation-run-details', 'feedback-run', run);
  const logPath = join(dir, 'runtime.log');
  const log = `[${at}][ERROR][test][synthetic feedback log]\n`;
  await writeFile(logPath, log);
  const channels = [
    { connectionId: 'test-connection', pluginId: 'test-channel', state: 'connected', groups: [] },
  ];

  await recordLocalObservation(storage);
  const prompts = attachPromptCaptureSqlite(storage);
  const captureId = 'synthetic-local-capture';
  const prompt = { instruction: 'prompt ordinary feedback must never collect' };
  await prompts.settings(context, true);
  await prompts.record(context, 'feedback-run', 'hh_input', () => prompt, undefined, captureId);

  let uploaded;
  const service = createDiagnosticService({
    storage,
    logPath,
    channels: async () => channels,
    upload: async (_context, id, file) => {
      uploaded = await readFile(file.path);
      return { objectKey: 'synthetic/' + id + '.zip' };
    },
  });
  service.startUpload(context, range);
  assert.equal((await waitUpload(service)).state, 'succeeded');
  const files = Object.fromEntries(
    Object.entries(unzipSync(uploaded)).map(([name, data]) => [name, strFromU8(data)]),
  );
  assert.deepEqual(Object.keys(files).sort(), [
    'channels.json',
    'decisions.jsonl',
    'executions.jsonl',
    'manifest.json',
    'runtime.log',
  ]);
  assert.equal(files['runtime.log'], log);
  assert.deepEqual(JSON.parse(files['channels.json']), channels);
  assert.deepEqual(JSON.parse(files['decisions.jsonl']).value.received, received);
  assert.deepEqual(files['executions.jsonl'].trimEnd().split('\n').map(JSON.parse), [
    { collection: 'conversation-run-details', id: 'feedback-run', value: run },
    { collection: 'conversation-views', id: 'main', value: view },
  ]);
  for (const content of Object.values(files)) {
    assert.ok(!content.includes(prompt.instruction));
    assert.doesNotMatch(content, /local-model-observation/);
  }
  assert.deepEqual((await prompts.prompt(context, captureId)).content, prompt);
});
