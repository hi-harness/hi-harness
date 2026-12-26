import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { allowsFreshBackgroundTool } from '../../packages/contracts/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import {
  createRuntimeSecretStore,
  createScopedSecretStore,
} from '../../packages/credentials/dist/index.js';
import { createVoiceCallService } from '../../packages/notifications/dist/index.js';
import { createVoiceCallToolService } from '../../packages/tools/dist/index.js';
import { createRuntimeVoiceCalls } from '../../apps/runtime-service/dist/bootstrap/conversations/voice-calls.js';

const context = {
  scope: { tenantId: 'test', accountId: 'alice', agentId: 'pa' },
  principalId: 'alice',
  requestId: 'req-1',
  traceId: 'trace-1',
};

const humanOrigin = {
  conversationId: 'conv-main',
  runId: 'run-1',
  trigger: { kind: 'human', messageId: 'msg-1' },
};

async function startMockVoiceServer(t) {
  const state = {
    calls: [],
    statusPolls: [],
    twilioStatus: 'no-answer',
    webhookStatus: 'no_answer',
    webhookStatusByPrefix: {},
    failNextWith: null,
    delayMs: 0,
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');

    if (state.delayMs > 0 && req.method === 'POST') {
      await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    }

    if (req.method === 'GET' && req.url?.startsWith('/voice-status')) {
      state.statusPolls.push(req.url);
      let status = state.webhookStatus;
      for (const [prefix, mapped] of Object.entries(state.webhookStatusByPrefix)) {
        if (req.url.startsWith(prefix)) {
          status = mapped;
          break;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status }));
      return;
    }

    if (req.method === 'POST' && req.url?.startsWith('/voice-webhook')) {
      const payload = JSON.parse(body);
      state.calls.push({ kind: 'webhook', url: req.url, payload, headers: req.headers });
      if (state.failNextWith) {
        const code = state.failNextWith;
        state.failNextWith = null;
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated_failure' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ providerCallId: `wh_${state.calls.length}` }));
      return;
    }

    if (req.method === 'POST' && req.url?.endsWith('/Calls.json')) {
      const params = new URLSearchParams(body);
      const entry = {
        kind: 'twilio',
        url: req.url,
        to: params.get('To'),
        from: params.get('From'),
        twiml: params.get('Twiml'),
        headers: req.headers,
      };
      state.calls.push(entry);
      if (state.failNextWith) {
        const code = state.failNextWith;
        state.failNextWith = null;
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 21211, message: 'Invalid number' }));
        return;
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sid: `CA_${state.calls.length}`, status: 'queued' }));
      return;
    }

    if (req.method === 'GET' && req.url?.includes('/Calls/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: state.twilioStatus }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    state,
  };
}

function extractSixDigitCode(spokenText) {
  const digits = spokenText.match(/\d/g);
  assert.ok(digits && digits.length >= 6, `Expected 6-digit verification code in: ${spokenText}`);
  return digits.slice(0, 6).join('');
}

async function createFixture(t, mockServer, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'hh-voice-call-'));
  const storage = await openSqliteStorage({ dataRoot: directory });
  const secretFile = join(directory, 'auth', 'voice-calls.json');
  const rawSecrets = createRuntimeSecretStore(secretFile);

  const harness = {
    now: new Date(2026, 10, 23, 14, 0, 0),
    outputQuiet: {
      reviewModel: null,
      dailyLimit: 12,
      cooldownMinutes: 5,
      quietEnabled: true,
      quietStart: 22,
      quietStartMinute: 0,
      quietEnd: 8,
      quietEndMinute: 0,
      mutedItems: [],
    },
    conditionVerdict: { pending: true },
    isConditionStillPending: null,
    pendingApprovals: [],
    runMap: new Map([
      ['run-1', { conversationId: 'conv-main' }],
      ['run-2', { conversationId: 'conv-main' }],
    ]),
    scheduled: new Map(),
    outcomes: [],
    errors: [],
    failSecretDeletes: false,
    // Called before each cleanup-queue operation ('get' | 'put' | 'delete'); throw to inject a fault.
    onCleanupQueueOp: null,
  };

  const faultableStorage = {
    transaction: (ctx, fn) =>
      storage.transaction(ctx, (tx) =>
        fn(
          new Proxy(tx, {
            get(target, property) {
              const value = target[property];
              if (typeof value !== 'function') return value;
              return async (collection, ...args) => {
                if (collection === 'voice-call-secret-cleanups') {
                  harness.onCleanupQueueOp?.(property);
                }
                return value.call(target, collection, ...args);
              };
            },
          }),
        ),
      ),
  };

  function makeService() {
    return createVoiceCallService({
      storage: faultableStorage,
      secrets: {
        read: (ctx, key) =>
          createScopedSecretStore(rawSecrets, ctx, 'notifications', 'voice-call').read(key),
        write: (ctx, key, value) =>
          createScopedSecretStore(rawSecrets, ctx, 'notifications', 'voice-call').write(key, value),
        delete: async (ctx, key) => {
          if (harness.failSecretDeletes) {
            throw new Error(`simulated_secret_delete_failure:${key}`);
          }
          return createScopedSecretStore(rawSecrets, ctx, 'notifications', 'voice-call').delete(
            key,
          );
        },
      },
      now: () => harness.now,
      verificationCooldownMs: options.verificationCooldownMs ?? 0,
      statusPollDelaysMs: [50],
      secretCleanupRetryDelaysMs: options.secretCleanupRetryDelaysMs ?? [50, 150],
      onError: (error) => {
        harness.errors.push(error);
      },
      getOutputSettings: async () => harness.outputQuiet,
      resolveRun: async (_ctx, runId) => harness.runMap.get(runId) ?? null,
      listPendingApprovalsForConversation: async (_ctx, _convId, runId) =>
        runId
          ? harness.pendingApprovals.filter((item) => item.runId === runId)
          : harness.pendingApprovals,
      isConditionStillPending: async (ctx, record) =>
        harness.isConditionStillPending
          ? harness.isConditionStillPending(ctx, record)
          : harness.conditionVerdict,
      onCallOutcome: (_ctx, record) => {
        harness.outcomes.push(record);
      },
      schedule(_ctx, key, atIso, callback) {
        harness.scheduled.set(key, { atIso, callback });
      },
      cancel(_ctx, key) {
        harness.scheduled.delete(key);
      },
    });
  }

  let service = makeService();
  t.after(async () => {
    await service.close();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function fireDueTimers() {
    for (const [key, entry] of [...harness.scheduled.entries()]) {
      if (Date.parse(entry.atIso) <= +harness.now) {
        harness.scheduled.delete(key);
        await entry.callback();
      }
    }
    for (let i = 0; i < 100 && !service.isIdle(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async function setupVerifiedWebhook(
    phoneNumber = '+14155550199',
    endpointPath = '/voice-webhook',
    statusUrl,
  ) {
    await service.settings(context, {
      phoneNumber,
      provider: {
        id: 'webhook',
        config: {
          endpointUrl: `${mockServer.baseUrl}${endpointPath}`,
          ...(statusUrl ? { statusUrl } : {}),
        },
        secrets: {
          authToken: 'secret-webhook-token',
          signingSecret: 'secret-hmac-key',
        },
      },
    });
    const started = await service.startVerification(context);
    assert.ok(started.verificationId);
    const verifyCall = mockServer.state.calls.at(-1);
    const code = extractSixDigitCode(verifyCall.payload.message);
    await service.confirmVerification(context, { code });
    return service.settings(context, { enabled: true });
  }

  return {
    directory,
    secretFile,
    storage,
    harness,
    get service() {
      return service;
    },
    async restart() {
      await service.close();
      harness.scheduled.clear();
      service = makeService();
      await service.resume(context);
      return service;
    },
    fireDueTimers,
    setupVerifiedWebhook,
  };
}

test('P0: registered tool catalog always mounts voice tools, while live session exposure and background authorization are enforced', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  const tools = createVoiceCallToolService(fx.service);

  // Fresh background sessions must disallow all voice call tools.
  assert.equal(allowsFreshBackgroundTool('voice_call_watch_approval'), false);
  assert.equal(allowsFreshBackgroundTool('voice_call_schedule_urgent'), false);
  assert.equal(allowsFreshBackgroundTool('voice_call_cancel'), false);

  // Registered catalog MUST include all 3 tools even while calls are disabled, preventing "Session tool not mounted".
  const registered = await tools.list(context, 'native', 'registered');
  assert.deepEqual(registered.map((tool) => tool.name).sort(), [
    'voice_call_cancel',
    'voice_call_schedule_urgent',
    'voice_call_watch_approval',
  ]);

  // Per-session tool list remains empty until enabled & verified.
  assert.deepEqual(await tools.list(context, 'run-1'), []);

  await fx.setupVerifiedWebhook();
  const activeTools = await tools.list(context, 'run-1');
  assert.equal(activeTools.length, 3);

  // Isolated fresh background run is rejected at invocation time.
  const freshDenied = await tools.invoke(context, {
    name: 'voice_call_schedule_urgent',
    callId: 'c1',
    runId: 'run-bg',
    origin: { ...humanOrigin, freshBackground: true },
    input: { category: 'urgent_alert' },
  });
  assert.equal(freshDenied.isError, true);
  assert.equal(freshDenied.output.error, 'tool_not_available_in_fresh_session');

  // Non-human background trigger is rejected at invocation time.
  const eventDenied = await tools.invoke(context, {
    name: 'voice_call_schedule_urgent',
    callId: 'c2',
    runId: 'run-ev',
    origin: {
      conversationId: 'conv-main',
      runId: 'run-ev',
      trigger: { kind: 'event', sourceId: 'e1', summary: 'event' },
    },
    input: { category: 'urgent_alert', itemRef: { type: 'task', id: 'task-1' } },
  });
  assert.equal(eventDenied.isError, true);
  assert.equal(eventDenied.output.error, 'forbidden');
});

test('P0: provider credential isolation and verification trust boundary reset on destination or provider change', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);

  await fx.setupVerifiedWebhook('+14155550199', '/voice-webhook-a');
  const secretRawBefore = await readFile(fx.secretFile, 'utf8');
  assert.ok(secretRawBefore.includes('secret-webhook-token'));

  // Changing webhook endpoint URL invalidates verification, disables calls, AND deletes the old destination secret.
  const moved = await fx.service.settings(context, {
    provider: {
      id: 'webhook',
      config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook-b` },
    },
  });
  assert.equal(moved.phoneNumberVerified, false);
  assert.equal(moved.enabled, false);
  assert.equal(moved.provider.configuredSecrets.authToken, false);
  assert.equal(moved.provider.configuredSecrets.signingSecret, false);

  // Old destination secret was purged and is NOT reused for the new endpoint.
  const secretRawAfter = await readFile(fx.secretFile, 'utf8');
  assert.ok(!secretRawAfter.includes('secret-webhook-token'));

  // Start verification on endpoint B, then switch endpoint before confirming -> stale code must be rejected.
  await fx.service.startVerification(context);
  const codeB = extractSixDigitCode(mockServer.state.calls.at(-1).payload.message);
  await fx.service.settings(context, {
    provider: {
      id: 'webhook',
      config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook-c` },
    },
  });
  await assert.rejects(
    () => fx.service.confirmVerification(context, { code: codeB }),
    /No active phone verification|changed/,
  );
});

test('P0: concurrent verification requests enforce rate limiting atomically and place only one call', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  mockServer.state.delayMs = 40;
  const fx = await createFixture(t, mockServer, { verificationCooldownMs: 60_000 });

  await fx.service.settings(context, {
    phoneNumber: '+14155550199',
    provider: {
      id: 'webhook',
      config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook` },
    },
  });

  const results = await Promise.allSettled(
    Array.from({ length: 5 }, () => fx.service.startVerification(context)),
  );
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');

  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 4);
  assert.equal(mockServer.state.calls.length, 1);
  for (const failure of rejected) {
    assert.equal(failure.reason.code, 'rate_limited');
  }
});

test('P1: run-scoped watch expires on run terminal while conversation-scoped watch persists; delay updates reschedule and cancelled escalations reopen', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook();
  const tools = createVoiceCallToolService(fx.service);

  // Default tool watch is run-scoped (bound to run-1) with 2-minute delay.
  const watchRes = await tools.invoke(context, {
    name: 'voice_call_watch_approval',
    callId: 'tc-1',
    runId: 'run-1',
    origin: humanOrigin,
    input: { delayMinutes: 2 },
  });
  assert.equal(watchRes.isError, false);
  assert.equal(watchRes.output.scope, 'run');

  // Finish run-1 -> run-scoped watch must expire automatically.
  await fx.service.onRunEvent(context, 'run-1', { type: 'terminal', state: 'succeeded' });

  // Now run-2 in the SAME conversation requests approval -> must use global default (10 min), NOT run-1's 2 min!
  const startMs = +fx.harness.now;
  await fx.service.onRunEvent(context, 'run-2', {
    type: 'approval_required',
    approvalRef: 'ref-r2',
    request: { id: 'apr-r2', title: 'Approve' },
  });
  const activeRun2 = (await fx.service.listCalls(context, { state: 'active' })).items[0];
  assert.equal(Date.parse(activeRun2.scheduledFor), startMs + 10 * 60_000);

  // P1: Updating global approvalDelayMinutes from 10 -> 1 updates the existing scheduled call!
  await fx.service.settings(context, { events: { approvalDelayMinutes: 1 } });
  const rescheduled = await fx.service.getCall(context, activeRun2.callId);
  assert.equal(Date.parse(rescheduled.scheduledFor), startMs + 1 * 60_000);

  // P1: Cancelling and re-creating a watch for the same pending approval reopens the cancelled record!
  await fx.service.cancelCall(context, activeRun2.callId);
  const afterCancel = await fx.service.getCall(context, activeRun2.callId);
  assert.equal(afterCancel.state, 'cancelled');

  fx.harness.pendingApprovals = [{ runId: 'run-2', approvalRef: 'ref-r2', approvalId: 'apr-r2' }];
  await fx.service.setWatch(context, {
    conversationId: 'conv-main',
    scope: 'run',
    runId: 'run-2',
    category: 'approval_pending',
    delayMinutes: 3,
  });
  const reopened = await fx.service.getCall(context, activeRun2.callId);
  assert.equal(reopened.state, 'scheduled');

  const callsBefore = mockServer.state.calls.length;
  fx.harness.now = new Date(+fx.harness.now + 3 * 60_000);
  await fx.fireDueTimers();
  assert.equal(mockServer.state.calls.length, callsBefore + 1);
  assert.equal((await fx.service.getCall(context, activeRun2.callId)).state, 'placed');
});

test('P1: revalidates condition before dialing for non-approval categories and skips unverifiable conditions', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook();
  const baseCalls = mockServer.state.calls.length;

  // Completed task -> cancelled before dialing.
  fx.harness.conditionVerdict = { pending: false, reason: 'already_handled' };
  const resolvedTaskCall = await fx.service.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 0,
    itemRef: { type: 'task', id: 'task-done' },
  });
  assert.equal(resolvedTaskCall.state, 'cancelled');
  assert.equal(resolvedTaskCall.reason, 'already_handled');
  assert.equal(mockServer.state.calls.length, baseCalls);

  // Unverifiable condition -> skipped before dialing.
  fx.harness.conditionVerdict = { pending: false, reason: 'unverifiable_condition' };
  const unverifiableCall = await fx.service.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 0,
    dedupeKey: 'alert:unverifiable',
  });
  assert.equal(unverifiableCall.state, 'skipped');
  assert.equal(unverifiableCall.reason, 'unverifiable_condition');
  assert.equal(mockServer.state.calls.length, baseCalls);
});

test('P2: restart recovers pending calls without redialing dialing calls AND resumes status polling for placed calls', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);

  await fx.setupVerifiedWebhook(
    '+14155550199',
    '/voice-webhook',
    `${mockServer.baseUrl}/voice-status/{providerCallId}`,
  );

  // Place a call that stays in 'placed' before restart.
  mockServer.state.webhookStatus = 'answered';
  const placed = await fx.service.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 0,
    dedupeKey: 'alert:poll-after-restart',
  });
  assert.equal(placed.state, 'placed');

  // Inject an interrupted dialing record into storage & active index.
  await fx.storage.transaction(context, async (tx) => {
    await tx.put('voice-call-requests', {
      id: 'vc_mid_crash',
      expectedRevision: null,
      value: {
        callId: 'vc_mid_crash',
        principalId: context.principalId,
        idempotencyKey: 'crash-idem',
        category: 'urgent_alert',
        triggerSource: 'agent_request',
        state: 'dialing',
        scheduledFor: fx.harness.now.toISOString(),
        createdAt: fx.harness.now.toISOString(),
        updatedAt: fx.harness.now.toISOString(),
        attemptedAt: fx.harness.now.toISOString(),
      },
    });
    const idx = await tx.get('voice-call-active-index', context.principalId);
    await tx.put('voice-call-active-index', {
      id: context.principalId,
      expectedRevision: idx?.revision ?? null,
      value: { ids: ['vc_mid_crash', ...(idx?.value.ids ?? [])] },
    });
  });

  const callsBeforeRestart = mockServer.state.calls.length;
  await fx.restart();

  // Interrupted dialing call becomes unknown_outcome and is never redialed.
  const crashed = await fx.service.getCall(context, 'vc_mid_crash');
  assert.equal(crashed.state, 'unknown_outcome');
  assert.equal(crashed.reason, 'unknown_after_restart');
  assert.equal(mockServer.state.calls.length, callsBeforeRestart);

  // Resumed status poll completes the placed call to answered.
  fx.harness.now = new Date(+fx.harness.now + 1_000);
  await fx.fireDueTimers();
  const afterPoll = await fx.service.getCall(context, placed.callId);
  assert.equal(afterPoll.state, 'answered');

  // Active list is now empty while history still contains the answered call.
  assert.equal((await fx.service.listCalls(context, { state: 'active' })).items.length, 0);
  const history = await fx.service.listCalls(context, { limit: 10 });
  assert.ok(
    history.items.some((item) => item.callId === placed.callId && item.state === 'answered'),
  );
});

test('deduplicates repeated approval events, omits sensitive text, enforces quiet hours, and cancels on approval_resolved or kill switch', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook();
  const baseCalls = mockServer.state.calls.length;

  // Duplicate approval_required events schedule only one call and spoken text omits sensitive details.
  const sensitiveEvent = {
    type: 'approval_required',
    approvalRef: 'ref-priv',
    request: {
      id: 'apr-priv',
      title: 'ROTATE_PROD_SECRET_TOKEN',
      command: 'secret-cmd --token=DO_NOT_SPEAK',
    },
  };
  await fx.service.onRunEvent(context, 'run-1', sensitiveEvent);
  await fx.service.onRunEvent(context, 'run-1', sensitiveEvent);
  assert.equal((await fx.service.listCalls(context, { state: 'active' })).items.length, 1);

  fx.harness.now = new Date(+fx.harness.now + 10 * 60_000);
  await fx.fireDueTimers();
  assert.equal(mockServer.state.calls.length, baseCalls + 1);
  const spoken = mockServer.state.calls.at(-1).payload.message;
  assert.ok(!spoken.includes('ROTATE_PROD_SECRET_TOKEN'));
  assert.ok(!spoken.includes('DO_NOT_SPEAK'));

  // approval_resolved before due time cancels the scheduled call.
  await fx.service.onRunEvent(context, 'run-1', {
    type: 'approval_required',
    approvalRef: 'ref-done',
    request: { id: 'apr-done', title: 'Approve' },
  });
  await fx.service.onRunEvent(context, 'run-1', {
    type: 'approval_resolved',
    approvalRef: 'ref-done',
    decision: 'allow',
  });
  fx.harness.now = new Date(+fx.harness.now + 15 * 60_000);
  await fx.fireDueTimers();
  assert.equal(mockServer.state.calls.length, baseCalls + 1);

  // Quiet hours skips due call without dialing.
  fx.harness.now = new Date(2026, 10, 23, 23, 0, 0);
  const quietSkipped = await fx.service.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 0,
    dedupeKey: 'alert:quiet-skip',
  });
  assert.equal(quietSkipped.state, 'skipped');
  assert.equal(quietSkipped.reason, 'quiet_hours');
  assert.equal(mockServer.state.calls.length, baseCalls + 1);

  // Turning calls off cancels pending scheduled calls immediately.
  fx.harness.now = new Date(2026, 10, 23, 15, 0, 0);
  const pending = await fx.service.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 20,
    dedupeKey: 'alert:kill-switch',
  });
  assert.equal(pending.state, 'scheduled');
  await fx.service.settings(context, { enabled: false });
  const cancelled = await fx.service.getCall(context, pending.callId);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.reason, 'settings_disabled');
});

test('immediate urgent_alert without itemRef dials even when clock advances between reads while delayed ones remain unverifiable', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const root = await mkdtemp(join(tmpdir(), 'hh-voice-clock-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const secrets = createRuntimeSecretStore(join(root, 'auth', 'voice-calls.json'));
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });

  // Clock advances by 5ms on every read, simulating a tick between timestamp captures.
  let currentMs = new Date(2026, 10, 23, 14, 0, 0, 0).getTime();
  const timers = new Map();
  const runtimeVoiceCalls = createRuntimeVoiceCalls({
    storage,
    secrets,
    conversations: {
      snapshot: async () => ({ turns: [] }),
      notifyRunUpdated: async () => {},
    },
    scheduler: () => ({
      clock: {
        schedule(_ctx, key, atMs, callback) {
          timers.set(key, { atMs, callback });
        },
        cancel(_ctx, key) {
          timers.delete(key);
        },
      },
    }),
    now: () => {
      const reading = new Date(currentMs);
      currentMs += 5;
      return reading;
    },
  });
  t.after(async () => {
    await runtimeVoiceCalls.close();
  });

  await runtimeVoiceCalls.settings(context, {
    phoneNumber: '+14155550199',
    provider: {
      id: 'webhook',
      config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook` },
      secrets: { signingSecret: 'clock-secret' },
    },
  });
  await runtimeVoiceCalls.startVerification(context);
  const code = extractSixDigitCode(mockServer.state.calls.at(-1).payload.message);
  await runtimeVoiceCalls.confirmVerification(context, { code });
  await runtimeVoiceCalls.settings(context, {
    enabled: true,
    quietHours: { mode: 'off' },
    events: { urgentAlert: true },
  });

  const callsBefore = mockServer.state.calls.length;
  const immediate = await runtimeVoiceCalls.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 0,
    dedupeKey: 'alert:immediate-advancing-clock',
  });
  assert.equal(immediate.scheduledFor, immediate.createdAt);
  assert.equal(immediate.state, 'placed');
  assert.equal(mockServer.state.calls.length, callsBefore + 1);

  const delayed = await runtimeVoiceCalls.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 1,
    dedupeKey: 'alert:delayed-advancing-clock',
  });
  assert.equal(delayed.state, 'scheduled');
  assert.ok(Date.parse(delayed.scheduledFor) > Date.parse(delayed.createdAt));

  currentMs = Date.parse(delayed.scheduledFor) + 1_000;
  for (const [key, timer] of [...timers.entries()]) {
    if (timer.atMs <= currentMs) {
      timers.delete(key);
      await timer.callback();
    }
  }
  const skipped = await runtimeVoiceCalls.getCall(context, delayed.callId);
  assert.equal(skipped.state, 'skipped');
  assert.equal(skipped.reason, 'unverifiable_condition');
  assert.equal(mockServer.state.calls.length, callsBefore + 1);
});

test('P0: rejected provider settings update preserves active provider configuration and credentials (including storage rollback)', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook('+14155550199', '/voice-webhook-a');

  // 1. Switching provider while requesting enabled: true fails trust-boundary validation.
  await assert.rejects(
    () =>
      fx.service.settings(context, {
        enabled: true,
        provider: {
          id: 'webhook',
          config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook-b` },
          secrets: { authToken: 'new-b-token' },
        },
      }),
    /Verify your phone number/,
  );

  // 2. Switching provider alongside invalid quiet hours fails before touching credentials.
  await assert.rejects(
    () =>
      fx.service.settings(context, {
        provider: {
          id: 'webhook',
          config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook-b` },
          secrets: { authToken: 'new-b-token' },
        },
        quietHours: {
          mode: 'custom',
          quietStart: 22,
          quietStartMinute: 0,
          quietEnd: 22,
          quietEndMinute: 0,
        },
      }),
    /cannot be identical/,
  );

  // 3. Unknown secret field alongside a valid secret field rejects without overwriting existing secrets.
  await assert.rejects(
    () =>
      fx.service.settings(context, {
        provider: {
          id: 'webhook',
          config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook-a` },
          secrets: { authToken: 'should-not-stick', unknownField: 'bad' },
        },
      }),
    /Unknown secret field/,
  );

  // Active provider and its credentials must remain completely intact and usable.
  const afterRejected = await fx.service.settings(context);
  assert.equal(afterRejected.enabled, true);
  assert.equal(afterRejected.phoneNumberVerified, true);
  assert.equal(afterRejected.provider.config.endpointUrl, `${mockServer.baseUrl}/voice-webhook-a`);
  assert.equal(afterRejected.provider.configuredSecrets.authToken, true);
  assert.equal(afterRejected.provider.configuredSecrets.signingSecret, true);

  const testCall = await fx.service.sendTestCall(context);
  assert.equal(testCall.state, 'placed');
  const lastCall = mockServer.state.calls.at(-1);
  assert.equal(lastCall.url, '/voice-webhook-a');
  assert.equal(lastCall.headers.authorization, 'Bearer secret-webhook-token');
  assert.ok(lastCall.headers['x-hi-harness-signature-256']);

  const rawSecretsAfterValidationFailures = await readFile(fx.secretFile, 'utf8');
  assert.ok(!rawSecretsAfterValidationFailures.includes('new-b-token'));
  assert.ok(!rawSecretsAfterValidationFailures.includes('should-not-stick'));

  // 4. Storage transaction failure rolls back newly written secrets and leaves old secrets untouched.
  let failSettingsWrite = true;
  const wrappedStorage = {
    transaction(ctx, fn) {
      return fx.storage.transaction(ctx, async (tx) => {
        const proxy = {
          get: (...args) => tx.get(...args),
          getMany: (...args) => tx.getMany(...args),
          list: (...args) => tx.list(...args),
          delete: (...args) => tx.delete(...args),
          put(collection, record) {
            if (failSettingsWrite && collection === 'voice-call-settings') {
              throw new Error('simulated_settings_tx_failure');
            }
            return tx.put(collection, record);
          },
        };
        return fn(proxy);
      });
    },
  };
  const rollbackService = createVoiceCallService({
    storage: wrappedStorage,
    secrets: {
      read: (ctx, key) =>
        createScopedSecretStore(
          createRuntimeSecretStore(fx.secretFile),
          ctx,
          'notifications',
          'voice-call',
        ).read(key),
      write: (ctx, key, value) =>
        createScopedSecretStore(
          createRuntimeSecretStore(fx.secretFile),
          ctx,
          'notifications',
          'voice-call',
        ).write(key, value),
      delete: (ctx, key) =>
        createScopedSecretStore(
          createRuntimeSecretStore(fx.secretFile),
          ctx,
          'notifications',
          'voice-call',
        ).delete(key),
    },
    now: () => fx.harness.now,
    schedule() {},
    cancel() {},
  });
  t.after(async () => {
    await rollbackService.close();
  });

  await assert.rejects(
    () =>
      rollbackService.settings(context, {
        provider: {
          id: 'webhook',
          config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook-b` },
          secrets: { authToken: 'rolled-back-token' },
        },
      }),
    /simulated_settings_tx_failure/,
  );

  failSettingsWrite = false;
  const afterRollback = await rollbackService.settings(context);
  assert.equal(afterRollback.enabled, true);
  assert.equal(afterRollback.provider.config.endpointUrl, `${mockServer.baseUrl}/voice-webhook-a`);
  assert.equal(afterRollback.provider.configuredSecrets.authToken, true);
  const rawSecretsAfterRollback = await readFile(fx.secretFile, 'utf8');
  assert.ok(rawSecretsAfterRollback.includes('secret-webhook-token'));
  assert.ok(!rawSecretsAfterRollback.includes('rolled-back-token'));
});

test('P1: concurrent partial settings updates keep every change and never overwrite an interleaved write', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook();

  // 1. Partial updates sent at the same time each merge onto the result of the previous one.
  await Promise.all([
    fx.service.settings(context, {
      quietHours: { mode: 'custom', quietStart: 23, quietStartMinute: 0 },
    }),
    fx.service.settings(context, { quietHours: { quietEnd: 9, quietEndMinute: 30 } }),
    fx.service.settings(context, { events: { approvalDelayMinutes: 3 } }),
    fx.service.settings(context, { locale: 'zh-CN' }),
  ]);
  const merged = await fx.service.settings(context);
  assert.deepEqual(merged.quietHours, {
    mode: 'custom',
    quietStart: 23,
    quietStartMinute: 0,
    quietEnd: 9,
    quietEndMinute: 30,
  });
  assert.equal(merged.events.approvalDelayMinutes, 3);
  assert.equal(merged.locale, 'zh-CN');
  assert.equal(merged.enabled, true);

  // 2. A settings write that lands after an update read the settings but before it commits
  //    (for example a verification confirmed elsewhere) makes the update fail instead of being lost.
  const scoped = (ctx) =>
    createScopedSecretStore(
      createRuntimeSecretStore(fx.secretFile),
      ctx,
      'notifications',
      'voice-call',
    );
  let interleave = null;
  const racing = createVoiceCallService({
    storage: fx.storage,
    secrets: {
      async read(ctx, key) {
        const write = interleave;
        interleave = null;
        if (write) await write();
        return scoped(ctx).read(key);
      },
      write: (ctx, key, value) => scoped(ctx).write(key, value),
      delete: (ctx, key) => scoped(ctx).delete(key),
    },
    now: () => fx.harness.now,
    schedule() {},
    cancel() {},
  });
  t.after(() => racing.close());
  interleave = () =>
    fx.storage.transaction(context, async (tx) => {
      const row = await tx.get('voice-call-settings', context.principalId);
      await tx.put('voice-call-settings', {
        id: context.principalId,
        expectedRevision: row.revision,
        value: { ...row.value, locale: 'en' },
      });
    });
  await assert.rejects(
    () => racing.settings(context, { events: { approvalDelayMinutes: 5 } }),
    (error) => error.code === 'conflict' && /changed while saving/.test(error.message),
  );
  const afterConflict = await fx.service.settings(context);
  assert.equal(afterConflict.locale, 'en');
  assert.equal(afterConflict.events.approvalDelayMinutes, 3);
  assert.equal(afterConflict.enabled, true);
});

test('P1: status polling binds each call to its original destination fingerprint and stops polling after destination change', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook(
    '+14155550199',
    '/voice-webhook-a',
    `${mockServer.baseUrl}/voice-status-a/{providerCallId}`,
  );

  mockServer.state.webhookStatusByPrefix = {
    '/voice-status-a/': 'placed',
    '/voice-status-b/': 'answered',
  };

  const placed = await fx.service.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 0,
    dedupeKey: 'alert:destination-bound-poll',
  });
  assert.equal(placed.state, 'placed');

  // Switch Webhook destination to endpoint B (whose status endpoint would falsely report "answered").
  await fx.service.settings(context, {
    provider: {
      id: 'webhook',
      config: {
        endpointUrl: `${mockServer.baseUrl}/voice-webhook-b`,
        statusUrl: `${mockServer.baseUrl}/voice-status-b/{providerCallId}`,
      },
      secrets: { authToken: 'token-b' },
    },
  });

  fx.harness.now = new Date(+fx.harness.now + 1_000);
  await fx.fireDueTimers();
  await fx.restart();
  fx.harness.now = new Date(+fx.harness.now + 1_000);
  await fx.fireDueTimers();

  assert.equal(
    mockServer.state.statusPolls.filter((url) => url.startsWith('/voice-status-b/')).length,
    0,
  );
  const afterChange = await fx.service.getCall(context, placed.callId);
  assert.equal(afterChange.state, 'placed');
  assert.equal((await fx.service.listCalls(context, { state: 'active' })).items.length, 0);
  assert.ok(
    (await fx.service.listCalls(context, { limit: 10 })).items.some(
      (item) => item.callId === placed.callId,
    ),
  );
});

test('P1: conversation watch updates and cancellations preserve run-level watch precedence', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook();
  const baseMs = +fx.harness.now;

  // Set a 2-minute run watch for run-1.
  await fx.service.setWatch(context, {
    conversationId: 'conv-main',
    scope: 'run',
    runId: 'run-1',
    category: 'approval_pending',
    delayMinutes: 2,
  });

  await fx.service.onRunEvent(context, 'run-1', {
    type: 'approval_required',
    approvalRef: 'ref-run1',
    request: { id: 'apr-run1', title: 'Approve run 1' },
  });
  await fx.service.onRunEvent(context, 'run-2', {
    type: 'approval_required',
    approvalRef: 'ref-run2',
    request: { id: 'apr-run2', title: 'Approve run 2' },
  });
  fx.harness.pendingApprovals = [
    { runId: 'run-1', approvalRef: 'ref-run1', approvalId: 'apr-run1' },
    { runId: 'run-2', approvalRef: 'ref-run2', approvalId: 'apr-run2' },
  ];

  const activeInitial = (await fx.service.listCalls(context, { state: 'active' })).items;
  const run1Call = activeInitial.find((c) => c.runId === 'run-1');
  const run2Call = activeInitial.find((c) => c.runId === 'run-2');
  assert.equal(Date.parse(run1Call.scheduledFor), baseMs + 2 * 60_000);
  assert.equal(Date.parse(run2Call.scheduledFor), baseMs + 10 * 60_000);

  // Setting a 9-minute conversation watch must update run-2 without overriding run-1's 2-minute watch.
  await fx.service.setWatch(context, {
    conversationId: 'conv-main',
    scope: 'conversation',
    category: 'approval_pending',
    delayMinutes: 9,
  });
  assert.equal(
    Date.parse((await fx.service.getCall(context, run1Call.callId)).scheduledFor),
    baseMs + 2 * 60_000,
  );
  assert.equal(
    Date.parse((await fx.service.getCall(context, run2Call.callId)).scheduledFor),
    baseMs + 9 * 60_000,
  );

  // Cancelling ONLY the conversation watch cancels run-2's call while preserving run-1's call and watch.
  await fx.service.cancelWatch(context, 'conv-main', { scope: 'conversation' });
  assert.equal((await fx.service.getCall(context, run2Call.callId)).state, 'cancelled');
  assert.equal((await fx.service.getCall(context, run1Call.callId)).state, 'scheduled');

  const callsBefore = mockServer.state.calls.length;
  fx.harness.now = new Date(baseMs + 2 * 60_000);
  await fx.fireDueTimers();
  assert.equal(mockServer.state.calls.length, callsBefore + 1);
  assert.equal((await fx.service.getCall(context, run1Call.callId)).state, 'placed');
});

test('P1: editing a pending watch preserves the original wait start time instead of restarting the countdown', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook();
  const startMs = +fx.harness.now;

  await fx.service.setWatch(context, {
    conversationId: 'conv-main',
    scope: 'run',
    runId: 'run-1',
    category: 'approval_pending',
    delayMinutes: 10,
  });
  await fx.service.onRunEvent(context, 'run-1', {
    type: 'approval_required',
    approvalRef: 'ref-edit-wait',
    request: { id: 'apr-edit-wait', title: 'Approve' },
  });
  fx.harness.pendingApprovals = [
    { runId: 'run-1', approvalRef: 'ref-edit-wait', approvalId: 'apr-edit-wait' },
  ];

  const [initialCall] = (await fx.service.listCalls(context, { state: 'active' })).items;
  assert.equal(Date.parse(initialCall.scheduledFor), startMs + 10 * 60_000);

  // Two minutes into the 10-minute wait, shorten the run watch to 5 minutes -> must fire at minute 5, not minute 7.
  fx.harness.now = new Date(startMs + 2 * 60_000);
  await fx.service.setWatch(context, {
    conversationId: 'conv-main',
    scope: 'run',
    runId: 'run-1',
    category: 'approval_pending',
    delayMinutes: 5,
  });
  const edited = await fx.service.getCall(context, initialCall.callId);
  assert.equal(Date.parse(edited.scheduledFor), startMs + 5 * 60_000);

  const callsBefore = mockServer.state.calls.length;
  fx.harness.now = new Date(startMs + 5 * 60_000);
  await fx.fireDueTimers();
  assert.equal(mockServer.state.calls.length, callsBefore + 1);
  assert.equal((await fx.service.getCall(context, initialCall.callId)).state, 'placed');
});

test('P1: replaying approval_required neither reopens a manually cancelled call nor shifts an active deadline', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook();
  const startMs = +fx.harness.now;

  const event = {
    type: 'approval_required',
    approvalRef: 'ref-replay',
    request: { id: 'apr-replay', title: 'Approve replay' },
  };
  await fx.service.onRunEvent(context, 'run-1', event);
  const [scheduled] = (await fx.service.listCalls(context, { state: 'active' })).items;
  assert.equal(Date.parse(scheduled.scheduledFor), startMs + 10 * 60_000);

  // Replaying the same event 3 minutes later must not push scheduledFor to minute 13.
  fx.harness.now = new Date(startMs + 3 * 60_000);
  await fx.service.onRunEvent(context, 'run-1', event);
  const afterReplayWhileScheduled = await fx.service.getCall(context, scheduled.callId);
  assert.equal(Date.parse(afterReplayWhileScheduled.scheduledFor), startMs + 10 * 60_000);

  // Manually cancel the call, then replay the approval_required event -> must remain cancelled and never dial.
  await fx.service.cancelCall(context, scheduled.callId);
  assert.equal((await fx.service.getCall(context, scheduled.callId)).state, 'cancelled');

  fx.harness.now = new Date(startMs + 4 * 60_000);
  await fx.service.onRunEvent(context, 'run-1', event);
  assert.equal((await fx.service.getCall(context, scheduled.callId)).state, 'cancelled');

  const callsBefore = mockServer.state.calls.length;
  fx.harness.now = new Date(startMs + 20 * 60_000);
  await fx.fireDueTimers();
  assert.equal(mockServer.state.calls.length, callsBefore);

  // Explicit user rescheduling via setWatch still reopens the cancelled escalation.
  fx.harness.pendingApprovals = [
    { runId: 'run-1', approvalRef: 'ref-replay', approvalId: 'apr-replay' },
  ];
  await fx.service.setWatch(context, {
    conversationId: 'conv-main',
    scope: 'run',
    runId: 'run-1',
    category: 'approval_pending',
    delayMinutes: 2,
  });
  assert.equal((await fx.service.getCall(context, scheduled.callId)).state, 'scheduled');
  fx.harness.now = new Date(+fx.harness.now + 2 * 60_000);
  await fx.fireDueTimers();
  assert.equal(mockServer.state.calls.length, callsBefore + 1);
});

test('P1: runtime event-backed alerts recheck action_deadline separately from decision-window expiry before dialing', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const root = await mkdtemp(join(tmpdir(), 'hh-voice-event-deadline-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const secrets = createRuntimeSecretStore(join(root, 'auth', 'voice-calls.json'));
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });

  let currentMs = new Date(2026, 10, 23, 14, 0, 0, 0).getTime();
  const timers = new Map();
  const runtimeVoiceCalls = createRuntimeVoiceCalls({
    storage,
    secrets,
    conversations: {
      snapshot: async () => ({ turns: [] }),
      notifyRunUpdated: async () => {},
    },
    scheduler: () => ({
      clock: {
        schedule(_ctx, key, atMs, callback) {
          timers.set(key, { atMs, callback });
        },
        cancel(_ctx, key) {
          timers.delete(key);
        },
      },
    }),
    now: () => new Date(currentMs),
  });
  t.after(async () => {
    await runtimeVoiceCalls.close();
  });

  await runtimeVoiceCalls.settings(context, {
    phoneNumber: '+14155550199',
    provider: {
      id: 'webhook',
      config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook` },
      secrets: { signingSecret: 'deadline-secret' },
    },
  });
  await runtimeVoiceCalls.startVerification(context);
  const code = extractSixDigitCode(mockServer.state.calls.at(-1).payload.message);
  await runtimeVoiceCalls.confirmVerification(context, { code });
  await runtimeVoiceCalls.settings(context, {
    enabled: true,
    quietHours: { mode: 'off' },
    events: { urgentAlert: true },
  });

  const makeEventRecord = (eventId, detail, expiredAt) => ({
    eventId,
    received: {
      receive_timestamp: new Date(currentMs).toISOString(),
      event: {
        request_id: `req-${eventId}`,
        timestamp: new Date(currentMs).toISOString(),
        client: { os: 'darwin', app: 'calendar', detail },
        body: { title: 'Deadline check' },
      },
    },
    ...(expiredAt ? { expiredAt } : {}),
    evaluation: { status: 'decided', batchId: 'b-1', decisions: [] },
  });

  await storage.transaction(
    context,
    async (tx) => {
      await tx.put('events', {
        id: 'evt-action-expired',
        expectedRevision: null,
        value: makeEventRecord('evt-action-expired', {
          action_deadline: new Date(currentMs + 2 * 60_000).toISOString(),
        }),
      });
      await tx.put('events', {
        id: 'evt-action-valid',
        expectedRevision: null,
        value: makeEventRecord('evt-action-valid', {
          action_deadline: new Date(currentMs + 10 * 60_000).toISOString(),
        }),
      });
      await tx.put('events', {
        id: 'evt-decision-expired',
        expectedRevision: null,
        value: makeEventRecord(
          'evt-decision-expired',
          { action_deadline: new Date(currentMs + 30 * 60_000).toISOString() },
          new Date(currentMs + 1 * 60_000).toISOString(),
        ),
      });
    },
    { stream: 'events' },
  );

  const callsBefore = mockServer.state.calls.length;
  const expiredActionCall = await runtimeVoiceCalls.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 5,
    itemRef: { type: 'event', id: 'evt-action-expired' },
  });
  const validActionCall = await runtimeVoiceCalls.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 5,
    itemRef: { type: 'event', id: 'evt-action-valid' },
  });
  const expiredDecisionCall = await runtimeVoiceCalls.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 5,
    itemRef: { type: 'event', id: 'evt-decision-expired' },
  });

  currentMs += 5 * 60_000;
  for (const [key, timer] of [...timers.entries()]) {
    if (timer.atMs <= currentMs) {
      timers.delete(key);
      await timer.callback();
    }
  }

  assert.equal(
    (await runtimeVoiceCalls.getCall(context, expiredActionCall.callId)).state,
    'cancelled',
  );
  assert.equal(
    (await runtimeVoiceCalls.getCall(context, expiredActionCall.callId)).reason,
    'already_handled',
  );
  assert.equal((await runtimeVoiceCalls.getCall(context, validActionCall.callId)).state, 'placed');
  assert.equal(
    (await runtimeVoiceCalls.getCall(context, expiredDecisionCall.callId)).state,
    'cancelled',
  );
  assert.equal(
    (await runtimeVoiceCalls.getCall(context, expiredDecisionCall.callId)).reason,
    'already_handled',
  );
  assert.equal(mockServer.state.calls.length, callsBefore + 1);
});

test('P2: webhooks without status polling retire placed calls from active index while preserving history', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook('+14155550199', '/voice-webhook');

  // Place 30 calls on a Webhook without statusUrl (no status polling work).
  for (let i = 0; i < 30; i++) {
    const record = await fx.service.scheduleCall(context, {
      category: 'urgent_alert',
      delayMinutes: 0,
      dedupeKey: `alert:no-poll-${i}`,
    });
    assert.equal(record.state, 'placed');
  }

  // Active index must be empty immediately, while history keeps all 30 calls paginated cleanly.
  assert.equal(
    (await fx.service.listCalls(context, { state: 'active', limit: 10 })).items.length,
    0,
  );
  const activeIndexRow = await fx.storage.transaction(context, (tx) =>
    tx.get('voice-call-active-index', context.principalId),
  );
  assert.deepEqual(activeIndexRow?.value.ids ?? [], []);

  const historyPage = await fx.service.listCalls(context, { limit: 10 });
  assert.equal(historyPage.items.length, 10);
  assert.ok(historyPage.nextCursor);

  // Legacy placed records left in active index without polling support are also retired on resume().
  await fx.storage.transaction(context, async (tx) => {
    const idx = await tx.get('voice-call-active-index', context.principalId);
    await tx.put('voice-call-active-index', {
      id: context.principalId,
      expectedRevision: idx?.revision ?? null,
      value: { ids: [historyPage.items[0].callId] },
    });
  });
  await fx.restart();
  assert.equal(
    (await fx.service.listCalls(context, { state: 'active', limit: 10 })).items.length,
    0,
  );
  const afterResumeIndex = await fx.storage.transaction(context, (tx) =>
    tx.get('voice-call-active-index', context.principalId),
  );
  assert.deepEqual(afterResumeIndex?.value.ids ?? [], []);
});

test('P1: provider credential cleanup failures stay isolated from pending call cancellation and retry to completion', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer, { secretCleanupRetryDelaysMs: [50, 150] });
  await fx.setupVerifiedWebhook(
    '+14155550199',
    '/voice-webhook-a',
    `${mockServer.baseUrl}/voice-status-a/{providerCallId}`,
  );

  // Create both an active pollable placed call and a pending scheduled call on provider A.
  mockServer.state.webhookStatusByPrefix = { '/voice-status-a/': 'placed' };
  const placedOnA = await fx.service.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 0,
    dedupeKey: 'alert:placed-before-cleanup-failure',
  });
  assert.equal(placedOnA.state, 'placed');

  const pendingOnA = await fx.service.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 15,
    dedupeKey: 'alert:scheduled-before-cleanup-failure',
  });
  assert.equal(pendingOnA.state, 'scheduled');

  // Simulate credential delete failures while switching from provider A to provider B.
  fx.harness.failSecretDeletes = true;
  const switchedToB = await fx.service.settings(context, {
    provider: {
      id: 'webhook',
      config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook-b` },
      secrets: { authToken: 'token-b-value' },
    },
  });

  // Persisted settings and reported result must agree.
  const persistedB = await fx.service.settings(context);
  assert.deepEqual(switchedToB, persistedB);
  assert.equal(switchedToB.enabled, false);
  assert.equal(switchedToB.phoneNumberVerified, false);
  assert.equal(switchedToB.provider.config.endpointUrl, `${mockServer.baseUrl}/voice-webhook-b`);
  assert.equal(switchedToB.provider.configuredSecrets.authToken, true);
  assert.ok(fx.harness.errors.length >= 1);

  // Pending call cancellation and stale status-poll retirement must NOT have been interrupted.
  const cancelledPending = await fx.service.getCall(context, pendingOnA.callId);
  assert.equal(cancelledPending.state, 'cancelled');
  assert.equal(cancelledPending.reason, 'settings_disabled');
  assert.equal((await fx.service.listCalls(context, { state: 'active' })).items.length, 0);

  // Old provider A secrets are still on disk awaiting retry, and tombstoned keys cannot resurface if switched back without new secrets.
  assert.ok((await readFile(fx.secretFile, 'utf8')).includes('secret-webhook-token'));
  const switchedBackNoSecrets = await fx.service.settings(context, {
    provider: {
      id: 'webhook',
      config: {
        endpointUrl: `${mockServer.baseUrl}/voice-webhook-a`,
        statusUrl: `${mockServer.baseUrl}/voice-status-a/{providerCallId}`,
      },
    },
  });
  assert.equal(switchedBackNoSecrets.provider.configuredSecrets.authToken, false);
  assert.equal(switchedBackNoSecrets.provider.configuredSecrets.signingSecret, false);

  // Once credential storage recovers, the scheduled retry purges both A's and B's orphaned secrets.
  fx.harness.failSecretDeletes = false;
  fx.harness.now = new Date(+fx.harness.now + 100);
  await fx.fireDueTimers();
  const rawAfterRetry = await readFile(fx.secretFile, 'utf8');
  assert.ok(!rawAfterRetry.includes('secret-webhook-token'));
  assert.ok(!rawAfterRetry.includes('secret-hmac-key'));
  assert.ok(!rawAfterRetry.includes('token-b-value'));

  // Also verify restart recovery drains persisted cleanup entries when all in-process retries failed.
  await fx.service.settings(context, {
    provider: {
      id: 'webhook',
      config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook-c` },
      secrets: { authToken: 'token-c-value' },
    },
  });
  fx.harness.failSecretDeletes = true;
  await fx.service.settings(context, {
    provider: {
      id: 'webhook',
      config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook-d` },
    },
  });
  assert.ok((await readFile(fx.secretFile, 'utf8')).includes('token-c-value'));

  // Exhaust scheduled retries while deletes are still failing.
  fx.harness.now = new Date(+fx.harness.now + 60);
  await fx.fireDueTimers();
  fx.harness.now = new Date(+fx.harness.now + 200);
  await fx.fireDueTimers();
  assert.ok((await readFile(fx.secretFile, 'utf8')).includes('token-c-value'));

  // On restart after storage recovers, resume() drains the persisted cleanup queue.
  fx.harness.failSecretDeletes = false;
  await fx.restart();
  assert.ok(!(await readFile(fx.secretFile, 'utf8')).includes('token-c-value'));
});

const cleanupTimerKeys = (fx) =>
  [...fx.harness.scheduled.keys()].filter((key) => key.includes(':voice-call-secret-cleanup:'));

const readCleanupQueue = (fx) =>
  fx.storage.transaction(context, (tx) =>
    tx.get('voice-call-secret-cleanups', context.principalId),
  );

test('P1: a failed cleanup-queue read during resume is retried without interrupting call recovery', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook();
  const pending = await fx.service.scheduleCall(context, {
    category: 'urgent_alert',
    delayMinutes: 15,
    dedupeKey: 'alert:resume-with-queue-read-failure',
  });
  await fx.storage.transaction(context, (tx) =>
    tx.put('voice-call-secret-cleanups', {
      id: context.principalId,
      expectedRevision: null,
      value: { keys: ['webhook:retired-target:authToken'] },
    }),
  );

  let failReads = 1;
  fx.harness.onCleanupQueueOp = (op) => {
    if (op === 'get' && failReads-- > 0) throw new Error('simulated_queue_read_failure');
  };
  await fx.restart();

  assert.ok(fx.harness.errors.some((error) => error.message === 'simulated_queue_read_failure'));
  assert.ok([...fx.harness.scheduled.keys()].some((key) => key.endsWith(pending.callId)));
  assert.equal(cleanupTimerKeys(fx).length, 1);

  fx.harness.now = new Date(+fx.harness.now + 60);
  await fx.fireDueTimers();
  assert.equal(await readCleanupQueue(fx), null);
  assert.equal(cleanupTimerKeys(fx).length, 0);
  assert.equal((await fx.service.getCall(context, pending.callId)).state, 'scheduled');
});

test('P1: cleanup-queue read failures after commit do not fail the settings change, while dialing stays fail-closed', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook();

  // Every queue read after the one inside the settings transaction fails.
  let committed = false;
  fx.harness.onCleanupQueueOp = (op) => {
    if (op === 'get' && committed) throw new Error('simulated_queue_read_failure');
    if (op === 'put') committed = true;
  };
  const saved = await fx.service.settings(context, {
    provider: {
      id: 'webhook',
      config: { endpointUrl: `${mockServer.baseUrl}/voice-webhook-b` },
      secrets: { authToken: 'token-b-value' },
    },
  });
  assert.equal(saved.provider.config.endpointUrl, `${mockServer.baseUrl}/voice-webhook-b`);
  assert.equal(saved.provider.configuredSecrets.authToken, true);
  assert.equal(cleanupTimerKeys(fx).length, 1);

  // Credentials must not be used while the cleanup queue cannot be checked.
  const callsBefore = mockServer.state.calls.length;
  await assert.rejects(fx.service.startVerification(context), /simulated_queue_read_failure/);
  assert.equal(mockServer.state.calls.length, callsBefore);

  fx.harness.onCleanupQueueOp = null;
  assert.deepEqual(await fx.service.settings(context), saved);
  fx.harness.now = new Date(+fx.harness.now + 60);
  await fx.fireDueTimers();
  assert.equal(await readCleanupQueue(fx), null);
  const rawSecrets = await readFile(fx.secretFile, 'utf8');
  assert.ok(!rawSecrets.includes('secret-webhook-token'));
  assert.ok(rawSecrets.includes('token-b-value'));
});

test('P1: cleanup stays scheduled when secrets are deleted but the queue update fails', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook();

  fx.harness.onCleanupQueueOp = (op) => {
    if (op === 'delete') throw new Error('simulated_queue_delete_failure');
  };
  await fx.service.settings(context, { provider: null });
  assert.ok(!(await readFile(fx.secretFile, 'utf8')).includes('secret-webhook-token'));
  assert.ok((await readCleanupQueue(fx)).value.keys.length > 0);
  assert.equal(cleanupTimerKeys(fx).length, 1);

  // Retries stay bounded: the [50, 150] backoff runs out while the failure persists.
  fx.harness.now = new Date(+fx.harness.now + 60);
  await fx.fireDueTimers();
  assert.equal(cleanupTimerKeys(fx).length, 1);
  fx.harness.now = new Date(+fx.harness.now + 200);
  await fx.fireDueTimers();
  assert.equal(cleanupTimerKeys(fx).length, 0);

  fx.harness.onCleanupQueueOp = null;
  await fx.restart();
  assert.equal(await readCleanupQueue(fx), null);
  assert.equal(cleanupTimerKeys(fx).length, 0);
});

test('P2: extending a call deadline while executeCall is running final checks prevents dialing at the old deadline', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook();
  const startMs = +fx.harness.now;

  await fx.service.setWatch(context, {
    conversationId: 'conv-main',
    scope: 'run',
    runId: 'run-1',
    category: 'approval_pending',
    delayMinutes: 5,
  });
  await fx.service.onRunEvent(context, 'run-1', {
    type: 'approval_required',
    approvalRef: 'ref-deadline-race',
    request: { id: 'apr-deadline-race', title: 'Approve deadline race' },
  });
  fx.harness.pendingApprovals = [
    { runId: 'run-1', approvalRef: 'ref-deadline-race', approvalId: 'apr-deadline-race' },
  ];

  const [scheduled] = (await fx.service.listCalls(context, { state: 'active' })).items;
  assert.equal(Date.parse(scheduled.scheduledFor), startMs + 5 * 60_000);

  let enteredCheck;
  let releaseCheck;
  const checkEntered = new Promise((resolve) => {
    enteredCheck = resolve;
  });
  const checkGate = new Promise((resolve) => {
    releaseCheck = resolve;
  });
  let interceptFirst = true;
  fx.harness.isConditionStillPending = async () => {
    if (interceptFirst) {
      interceptFirst = false;
      enteredCheck();
      await checkGate;
    }
    return { pending: true };
  };

  // Trigger the timer at minute 5 and pause executeCall inside its final condition check.
  const callsBefore = mockServer.state.calls.length;
  fx.harness.now = new Date(startMs + 5 * 60_000);
  const firstRun = fx.fireDueTimers();
  await checkEntered;

  // Extend the watch to 15 minutes while executeCall is awaiting its pre-dial check.
  await fx.service.setWatch(context, {
    conversationId: 'conv-main',
    scope: 'run',
    runId: 'run-1',
    category: 'approval_pending',
    delayMinutes: 15,
  });

  // Let the original executeCall callback finish; it must abort without dialing.
  releaseCheck();
  await firstRun;

  assert.equal(mockServer.state.calls.length, callsBefore);
  const afterRace = await fx.service.getCall(context, scheduled.callId);
  assert.equal(afterRace.state, 'scheduled');
  assert.equal(Date.parse(afterRace.scheduledFor), startMs + 15 * 60_000);

  // At minute 15, the rescheduled timer fires and places the call once.
  fx.harness.now = new Date(startMs + 15 * 60_000);
  await fx.fireDueTimers();
  assert.equal(mockServer.state.calls.length, callsBefore + 1);
  assert.equal((await fx.service.getCall(context, scheduled.callId)).state, 'placed');
});

test('P2: creating a conversation watch after cancelling a run watch reopens the pending approval escalation', async (t) => {
  const mockServer = await startMockVoiceServer(t);
  const fx = await createFixture(t, mockServer);
  await fx.setupVerifiedWebhook();

  // Create a run-level watch for run-1 and trigger a pending approval.
  await fx.service.setWatch(context, {
    conversationId: 'conv-main',
    scope: 'run',
    runId: 'run-1',
    category: 'approval_pending',
    delayMinutes: 5,
  });
  await fx.service.onRunEvent(context, 'run-1', {
    type: 'approval_required',
    approvalRef: 'ref-scope-switch',
    request: { id: 'apr-scope-switch', title: 'Approve scope switch' },
  });
  fx.harness.pendingApprovals = [
    { runId: 'run-1', approvalRef: 'ref-scope-switch', approvalId: 'apr-scope-switch' },
  ];

  const [call] = (await fx.service.listCalls(context, { state: 'active' })).items;
  assert.equal(call.state, 'scheduled');

  // Cancel the run-level watch -> call becomes cancelled and run-level watch is removed.
  await fx.service.cancelWatch(context, 'conv-main', { scope: 'run', runId: 'run-1' });
  assert.equal((await fx.service.getCall(context, call.callId)).state, 'cancelled');

  // Create a conversation-level watch -> must reopen the cancelled escalation now that no run watch is active.
  const switchMs = +fx.harness.now;
  await fx.service.setWatch(context, {
    conversationId: 'conv-main',
    scope: 'conversation',
    category: 'approval_pending',
    delayMinutes: 3,
  });
  const reopened = await fx.service.getCall(context, call.callId);
  assert.equal(reopened.state, 'scheduled');
  assert.equal(Date.parse(reopened.scheduledFor), switchMs + 3 * 60_000);

  // Fire at the new conversation watch deadline -> dials once.
  const callsBefore = mockServer.state.calls.length;
  fx.harness.now = new Date(switchMs + 3 * 60_000);
  await fx.fireDueTimers();
  assert.equal(mockServer.state.calls.length, callsBefore + 1);
  assert.equal((await fx.service.getCall(context, call.callId)).state, 'placed');

  // Verify the negative invariant: if a run-level watch IS still active and only the call was cancelled,
  // creating a conversation watch must NOT override the active run-level watch.
  await fx.service.setWatch(context, {
    conversationId: 'conv-main',
    scope: 'run',
    runId: 'run-2',
    category: 'approval_pending',
    delayMinutes: 5,
  });
  await fx.service.onRunEvent(context, 'run-2', {
    type: 'approval_required',
    approvalRef: 'ref-still-run-watched',
    request: { id: 'apr-still-run-watched', title: 'Approve still watched' },
  });
  fx.harness.pendingApprovals = [
    { runId: 'run-2', approvalRef: 'ref-still-run-watched', approvalId: 'apr-still-run-watched' },
  ];
  const [run2Call] = (await fx.service.listCalls(context, { state: 'active' })).items;
  await fx.service.cancelCall(context, run2Call.callId);
  assert.equal((await fx.service.getCall(context, run2Call.callId)).state, 'cancelled');

  await fx.service.setWatch(context, {
    conversationId: 'conv-main',
    scope: 'conversation',
    category: 'approval_pending',
    delayMinutes: 2,
  });
  assert.equal((await fx.service.getCall(context, run2Call.callId)).state, 'cancelled');
});
