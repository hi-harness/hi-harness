import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { createChatClient, createGatewayClient } from '../../packages/client-sdk/dist/index.js';
import { localAgentDefinePlugin } from '../../plugins/agent-definitions/local/dist/index.js';
import { piInstallations } from '../fixtures/pi-cli.mjs';
import { testDirectory } from '../support/test-directory.mjs';

async function writeCatalog(catalogPath, pluginIds) {
  const installedPath = process.env.HH_PLUGIN_CATALOG;
  const installed = JSON.parse(await readFile(installedPath, 'utf8')).plugins;
  const selected = pluginIds.map((id) => {
    const entry = installed.find((plugin) => plugin.manifest.id === id);
    assert.ok(entry, `missing plugin ${id} in catalog`);
    return { ...entry, module: resolve(dirname(installedPath), entry.module) };
  });
  await writeFile(catalogPath, JSON.stringify({ version: 1, plugins: selected }));
}

function writeSseTurn(res, model, toolCall, content = 'Done.') {
  const delta = toolCall
    ? {
        tool_calls: [
          {
            index: 0,
            id: toolCall[0],
            type: 'function',
            function: { name: toolCall[1], arguments: JSON.stringify(toolCall[2]) },
          },
        ],
      }
    : { content };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [value, reason] of [
    [{ role: 'assistant' }, null],
    [delta, null],
    [{}, toolCall ? 'tool_calls' : 'stop'],
  ]) {
    res.write(
      `data: ${JSON.stringify({
        id: 'main-replay-fixture',
        object: 'chat.completion.chunk',
        created: 1,
        model,
        choices: [{ index: 0, delta: value, finish_reason: reason }],
      })}\n\n`,
    );
  }
  res.end('data: [DONE]\n\n');
}

function messageText(message) {
  if (!message) return '';
  const { content } = message;
  return Array.isArray(content)
    ? content.map((part) => part.text ?? '').join('\n')
    : String(content ?? '');
}

async function startMainHarness(t, { name, plugins, onCompletion, profileIds = ['pi'] }) {
  const dataRoot = await testDirectory(name);
  const runtimeConfigPath = join(dataRoot, 'runtime.json');
  const pluginCatalog = join(dataRoot, 'plugins.json');
  await writeFile(
    runtimeConfigPath,
    JSON.stringify({
      profiles: profileIds.map((profileId) => ({ kind: 'pi', profileId, cwd: dataRoot })),
    }),
  );
  await writeCatalog(pluginCatalog, plugins);

  const provider = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    onCompletion(body, res);
  });
  await new Promise((resolveListen) => provider.listen(0, '127.0.0.1', resolveListen));

  const token = 'main-replay-test-token-'.repeat(2);
  let service;
  t.after(async () => {
    try {
      await service?.stop();
    } catch (error) {
      t.diagnostic(inspect(error, { depth: 5 }));
      throw error;
    } finally {
      provider.closeAllConnections();
      await new Promise((resolveClose, reject) =>
        provider.close((error) => (error ? reject(error) : resolveClose())),
      );
    }
  });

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
          providers: {
            local: {
              protocol: 'chat-completions',
              model: 'replay-fixture',
              baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
              apiKey: 'fixture',
            },
          },
        },
      },
    ),
    {
      agentDefineProviders: [localAgentDefinePlugin],
      harnessInstallations: piInstallations,
    },
  );

  const gateway = createGatewayClient({ baseUrl: service.url, token });
  const transport = {
    request: (path, method = 'GET', body) => gateway.request(method, path, body),
  };
  const chat = createChatClient(transport);
  const { conversationId } = await chat.main('pi');
  await chat.selectRuntime(conversationId, {
    profileId: 'pi',
    model: { provider: 'hh-local', id: 'replay-fixture' },
    permission: 'ask',
  });

  async function sendAndWait(text, key) {
    const { turn } = await gateway.send(conversationId, text, key);
    await t.waitFor(
      async () => {
        const { turns } = await gateway.snapshot();
        assert.equal(turns.find(({ turnId }) => turnId === turn.turnId)?.state, 'succeeded');
      },
      { timeout: 10_000 },
    );
  }

  return { service, gateway, chat, conversationId, sendAndWait };
}

// The fixture model scripts each tool call. These tests cover the Main tool path end to end;
// they do not show whether a real model chooses these tools.
test('a pending channel event stays out of automatic recall and reaches Main through events_search', async (t) => {
  const userInputs = [];
  const toolsSeen = new Set();
  const searchOutputs = [];

  const harness = await startMainHarness(t, {
    name: 'hh-main-pending-event-lookup-',
    plugins: ['storage-sqlite', 'webhook'],
    onCompletion({ model, messages, tools }, res) {
      for (const tool of tools ?? []) toolsSeen.add(tool.function.name);
      const latest = messages.at(-1);
      if (latest?.role === 'user') {
        userInputs.push(messageText(latest));
        return writeSseTurn(res, model, ['search-kbr', 'events_search', { query: 'KBR' }]);
      }
      if (latest?.tool_call_id === 'search-kbr') {
        const output = messageText(latest);
        searchOutputs.push(output);
        return writeSseTurn(res, model, [
          'reply-kbr',
          'request_output',
          {
            reason: 'direct_reply',
            content: {
              type: 'text',
              text: 'According to the recent webhook message, KBR stands for Key Business Review.',
            },
          },
        ]);
      }
      return writeSseTurn(res, model, undefined, 'Done.');
    },
  });

  const { connectionId } = await harness.gateway.request('POST', '/v1/connections', {
    pluginId: 'webhook',
    applicationId: 'webhook',
    identity: { name: 'Team Chat' },
  });
  await harness.gateway.request('POST', `/v1/connections/${connectionId}/start`, {});
  const { url: ingestUrl } = await harness.gateway.request(
    'POST',
    `/v1/connections/${connectionId}/ingest-url`,
    {},
  );
  const ingestReply = await fetch(ingestUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      event_id: 'evt-kbr-definition',
      text: 'KBR stands for Key Business Review, used in quarterly planning.',
    }),
  });
  assert.equal(ingestReply.status, 200);
  const [receipt] = await ingestReply.json();
  assert.equal(receipt.status, 'persisted');

  const storedEvent = await harness.gateway.request('GET', `/v1/events/${receipt.eventId}`);
  assert.equal(storedEvent.evaluation, null);

  await harness.sendAndWait('What does KBR mean?', 'ask-kbr');

  assert.equal(userInputs.length, 1);
  // Automatic recall stays limited to durable memory and does not inject the unprocessed event.
  assert.ok(!userInputs[0].includes('Key Business Review'));
  assert.ok(toolsSeen.has('events_search'), [...toolsSeen].join(','));
  assert.ok(toolsSeen.has('memory_search_originals'), [...toolsSeen].join(','));
  assert.equal(searchOutputs.length, 1);
  assert.match(searchOutputs[0], /Key Business Review/);

  const snapshot = await harness.chat.get(harness.conversationId);
  const reply = snapshot.messages.filter((m) => m.role === 'assistant').at(-1);
  assert.match(reply?.text ?? '', /Key Business Review/);

  await t.waitFor(async () => assert.equal(await harness.service.tryPauseForRestart(), true), {
    timeout: 10_000,
  });
});

test('Main keeps a standalone follow-up open across a distractor and reports it once on confirmation', async (t) => {
  const toolsSeen = new Set();
  let createdTaskId;
  const updates = [];
  const title = 'Follow up on GMV_NET metric definition and notify user';
  const request = 'Tell me once the GMV_NET metric definition is decided.';
  const confirmation = 'Finance finalized GMV_NET: gross GMV minus cancellations and refunds.';
  const distractor = 'Finance finalized GMV_GROSS only. GMV_NET is still pending.';
  const result = 'GMV_NET is now finalized: gross GMV minus cancellations and refunds.';
  // Keep the scheduled check after all scripted user turns, even across time zones.
  const checkDate = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);

  const harness = await startMainHarness(t, {
    name: 'hh-main-followup-agent-task-',
    plugins: ['storage-sqlite'],
    onCompletion({ model, messages, tools }, res) {
      for (const tool of tools ?? []) toolsSeen.add(tool.function.name);
      const latest = messages.at(-1);
      if (latest?.role === 'user') {
        const input = messageText(latest);
        if (!createdTaskId && input.includes(request)) {
          return writeSseTurn(res, model, [
            'create-followup-task',
            'tasks_create',
            {
              worker: 'agent',
              title,
              description:
                'Track the finalized GMV_NET metric definition and report back once confirmed.',
              doneWhen: ['GMV_NET metric definition is finalized and delivered to the user'],
              checkAt: { date: checkDate, time: '15:00' },
              dueAt: null,
            },
          ]);
        }
        if (!input.includes(distractor) && !input.includes(confirmation)) {
          return writeSseTurn(res, model);
        }

        // Read the same receipts Pi sees. Only the first update gets the task board delta.
        const receipt = (id) => {
          const tool = messages.find((m) => m.role === 'tool' && m.tool_call_id === id);
          return tool && JSON.parse(messageText(tool));
        };
        const task = receipt('complete-followup-task') ?? receipt('create-followup-task');
        const delivery = receipt('deliver-followup-result');
        updates.push({ messages, task, delivery });
        if (input.includes(distractor) || delivery) {
          const text = delivery ? 'Already reported.' : 'Still tracking GMV_NET.';
          return writeSseTurn(res, model, [
            delivery ? 'ack-replay' : 'ack-distractor',
            'request_output',
            { reason: 'direct_reply', content: { type: 'text', text } },
          ]);
        }
        if (task) {
          return writeSseTurn(res, model, [
            'complete-followup-task',
            'tasks_edit',
            {
              taskId: task.taskId,
              expectedRevision: task.revision,
              patch: { state: 'done' },
            },
          ]);
        }
      }
      if (latest?.tool_call_id === 'create-followup-task') {
        const created = JSON.parse(messageText(latest));
        createdTaskId = created.taskId;
        return writeSseTurn(res, model, [
          'ack-followup-task',
          'request_output',
          {
            reason: 'direct_reply',
            content: {
              type: 'text',
              text: 'Got it. I created an agent follow-up task and will report back once GMV_NET is finalized.',
            },
          },
        ]);
      }
      if (latest?.tool_call_id === 'complete-followup-task') {
        if (JSON.parse(messageText(latest)).state !== 'done') return writeSseTurn(res, model);
        return writeSseTurn(res, model, [
          'deliver-followup-result',
          'request_output',
          { reason: 'direct_reply', content: { type: 'text', text: result } },
        ]);
      }
      return writeSseTurn(res, model, undefined, 'Done.');
    },
  });

  const { chat, conversationId, gateway, sendAndWait, service } = harness;
  await sendAndWait(request, 'ask-followup-gmv-net');

  assert.ok(toolsSeen.has('tasks_create'), [...toolsSeen].join(','));
  assert.ok(toolsSeen.has('tasks_edit'), [...toolsSeen].join(','));
  assert.ok(toolsSeen.has('tasks_list'), [...toolsSeen].join(','));
  assert.ok(toolsSeen.has('request_output'), [...toolsSeen].join(','));
  assert.ok(createdTaskId);

  const tasks = async () => (await gateway.request('GET', '/v1/tasks?limit=100')).items;
  const deliveries = (snapshot) =>
    snapshot.messages.filter((m) => m.role === 'assistant' && m.text === result).map((m) => m.id);
  const initial = await tasks();
  assert.equal(initial.length, 1);
  const [created] = initial;
  assert.equal(created.taskId, createdTaskId);
  assert.deepEqual(deliveries(await chat.get(conversationId)), []);
  assert.equal(created.worker, 'agent');
  assert.equal(created.state, 'open');
  assert.equal(created.goalId, null);
  assert.equal(created.conversationId, conversationId);
  assert.deepEqual(created.doneWhen, [
    'GMV_NET metric definition is finalized and delivered to the user',
  ]);
  assert.ok(Date.parse(created.checkAt) > Date.now(), 'follow-up must not already be due');
  assert.equal(created.dueAt, null);

  // No dedicated Goal was needed for a standalone follow-up question.
  const goals = await gateway.request('GET', '/v1/goals');
  assert.equal(goals.items.length, 0);

  await sendAndWait(distractor, 'unrelated-finance-update');
  assert.deepEqual(
    (await tasks()).map(({ taskId, state }) => [taskId, state]),
    [[created.taskId, 'open']],
  );
  assert.deepEqual(deliveries(await chat.get(conversationId)), []);

  await sendAndWait(confirmation, 'resolve-followup-gmv-net');
  assert.equal(updates.length, 2);
  for (const { messages, task, delivery } of updates) {
    const inputs = messages.filter((m) => m.role === 'user').map(messageText);
    assert.ok(
      inputs.some((text) => text.includes(request)),
      'original request missing',
    );
    assert.ok(
      inputs.some((text) => text.includes(created.taskId) && text.includes(title)),
      'open task missing from the board',
    );
    assert.equal(task?.taskId, created.taskId);
    assert.equal(task.revision, created.revision);
    assert.equal(delivery, undefined);
  }
  const completed = await chat.task(created.taskId);
  assert.equal(completed.state, 'done');
  const delivered = deliveries(await chat.get(conversationId));
  assert.equal(delivered.length, 1);
  assert.ok(delivered[0]);

  // Use a new client key so the replay reaches Pi instead of hitting transport deduplication.
  await sendAndWait(confirmation, 'repeat-finance-update');
  assert.equal(updates.length, 3);
  const { task, delivery } = updates[2];
  assert.equal(task?.taskId, created.taskId);
  assert.equal(task.state, 'done');
  assert.equal(task.revision, completed.revision);
  assert.equal(delivery?.expression?.conversation, result);
  assert.equal(
    delivery.deliveries.find((d) => d.channelId === 'conversation')?.messageId,
    delivered[0],
  );
  const replay = await chat.get(conversationId);
  assert.deepEqual(
    replay.messages.filter((m) => m.role === 'user').map((m) => m.text),
    [request, distractor, confirmation, confirmation],
  );
  assert.deepEqual(deliveries(replay), delivered);
  assert.deepEqual(
    (await tasks()).map(({ taskId, revision }) => [taskId, revision]),
    [[created.taskId, completed.revision]],
  );

  await t.waitFor(async () => assert.equal(await service.tryPauseForRestart(), true), {
    timeout: 10_000,
  });
});

test('Main completes the original follow-up once after switching to a new Pi session', async (t) => {
  const request = 'Tell me when the dispatch date for the test shipment is confirmed.';
  const taskTitle = 'Report the confirmed dispatch date';
  const confirmation = 'The warehouse confirmed that the test shipment leaves on Friday.';
  const result = 'The test shipment is scheduled to leave on Friday.';
  let recoveredTask;

  const harness = await startMainHarness(t, {
    name: 'hh-main-cross-session-followup-',
    plugins: ['storage-sqlite'],
    profileIds: ['pi', 'pi-followup'],
    onCompletion({ model, messages }, res) {
      const latest = messages.at(-1);
      if (latest?.role === 'user') {
        const input = messageText(latest);
        if (input.includes(confirmation)) {
          return writeSseTurn(res, model, ['list-followups', 'tasks_list', { scope: 'current' }]);
        }
        if (input.includes(request)) {
          return writeSseTurn(res, model, [
            'create-dispatch-followup',
            'tasks_create',
            {
              worker: 'agent',
              title: taskTitle,
              description: 'Wait for the warehouse to confirm the dispatch date.',
              doneWhen: ['Report the confirmed dispatch date to the user'],
              checkAt: null,
              dueAt: null,
            },
          ]);
        }
      }
      if (latest?.tool_call_id === 'create-dispatch-followup') {
        return writeSseTurn(res, model, [
          'ack-dispatch-followup',
          'request_output',
          {
            reason: 'direct_reply',
            content: {
              type: 'text',
              text: 'I will follow up once the dispatch date is confirmed.',
            },
          },
        ]);
      }
      if (latest?.tool_call_id === 'list-followups') {
        const list = JSON.parse(messageText(latest));
        recoveredTask = list.items?.find((task) => task.title === taskTitle);
        if (recoveredTask?.state === 'open') {
          return writeSseTurn(res, model, [
            'complete-dispatch-followup',
            'tasks_edit',
            {
              taskId: recoveredTask.taskId,
              expectedRevision: recoveredTask.revision,
              patch: { state: 'done' },
            },
          ]);
        }
      }
      if (latest?.tool_call_id === 'complete-dispatch-followup') {
        const receipt = JSON.parse(messageText(latest));
        if (receipt.state === 'done') {
          return writeSseTurn(res, model, [
            'report-dispatch-date',
            'request_output',
            { reason: 'direct_reply', content: { type: 'text', text: result } },
          ]);
        }
      }
      return writeSseTurn(res, model);
    },
  });

  const { chat, conversationId, gateway, sendAndWait, service } = harness;
  await sendAndWait(request, 'ask-date');
  const before = await chat.get(conversationId);
  assert.ok(before.nativeSessionId);
  const { items: pending } = await gateway.request('GET', '/v1/tasks?limit=100');
  assert.equal(pending.length, 1);
  const [original] = pending;
  assert.equal(original.title, taskTitle);
  assert.equal(original.state, 'open');
  assert.equal(original.conversationId, conversationId);
  const deliveries = (snapshot) =>
    snapshot.messages.filter((message) => message.role === 'assistant' && message.text === result);
  assert.equal(deliveries(before).length, 0);

  await chat.selectRuntime(conversationId, {
    profileId: 'pi-followup',
    model: { provider: 'hh-local', id: 'replay-fixture' },
    permission: 'ask',
  });
  await sendAndWait(confirmation, 'confirm-date');
  const resumed = await chat.get(conversationId);
  assert.equal(resumed.profileId, 'pi-followup');
  assert.ok(resumed.nativeSessionId);
  assert.notEqual(resumed.nativeSessionId, before.nativeSessionId);
  assert.equal(recoveredTask?.taskId, original.taskId);
  assert.equal(recoveredTask.revision, original.revision);
  const completed = await chat.task(original.taskId);
  assert.equal(completed.state, 'done');
  assert.equal(completed.conversationId, conversationId);
  assert.equal(deliveries(resumed).length, 1);

  await sendAndWait(confirmation, 'confirm-date');
  const { items: afterRetry } = await gateway.request('GET', '/v1/tasks?limit=100');
  assert.deepEqual(
    afterRetry.map(({ taskId, revision }) => ({ taskId, revision })),
    [{ taskId: original.taskId, revision: completed.revision }],
  );
  assert.equal(deliveries(await chat.get(conversationId)).length, 1);

  await t.waitFor(async () => assert.equal(await service.tryPauseForRestart(), true), {
    timeout: 10_000,
  });
});
