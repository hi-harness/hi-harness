import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createEventDecisionService,
  createEventService,
} from '../../packages/events/dist/index.js';
import { createJevDecisionProvider } from '../../packages/jev-client/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/tests/legacy/dist/index.js';

const context = {
  scope: { tenantId: 'test', accountId: 'owner', agentId: 'default' },
  principalId: 'owner',
  requestId: 'test',
  traceId: 'test',
};
const goals = ['sales', 'support', 'product', 'finance'];
const snapshot = {
  routing_rules: goals.map((id) => ({
    target: { type: 'goal_session', id },
    description: id,
    progress: '',
    todo: [],
  })),
  subscriptions: { subscribed: [], available: [] },
  user_profile: '',
};

async function evaluateAndDeliver(t, responses) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const batchSizes = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const questions = Object.keys(JSON.parse(Buffer.concat(chunks)).questions);
    const choices = responses[batchSizes.length];
    batchSizes.push(questions.length);
    if (!choices) {
      response.writeHead(503).end();
      return;
    }
    response.setHeader('content-type', 'application/json');
    const answers = Object.fromEntries(
      questions.map((id, index) => [id, { type: 'choice', choice: choices[index] }]),
    );
    response.end(JSON.stringify({ answers }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  });

  const directory = await mkdtemp(join(tmpdir(), 'hh-event-batches-'));
  const storage = await openSqliteStorage({ dataRoot: directory });
  t.after(async () => {
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const delivered = [];
  const service = createEventService({
    storage,
    snapshot: async () => snapshot,
    decision: createEventDecisionService(
      createJevDecisionProvider({ endpoint: `http://127.0.0.1:${server.address().port}/judge` }),
    ),
    receiver: {
      async accept(_context, delivery) {
        delivered.push(delivery.target.id);
        return { batch_id: delivery.deliveryId, status: 'accepted' };
      },
    },
  });
  const { eventId } = await service.ingest(context, {
    request_id: 'source',
    timestamp: '2026-11-09T08:00:00Z',
    client: { os: 'service', app: 'test', detail: {} },
    body: { text: 'new evidence' },
  });
  await service.processPending(context);
  t.mock.timers.tick(5000);
  await service.processDeliveries(context);
  return { batchSizes, delivered, evaluation: (await service.get(context, eventId)).evaluation };
}

test('merging HTTP batches delivers only to the actionable goal in each response', async (t) => {
  const { batchSizes, delivered } = await evaluateAndDeliver(t, [
    ['record', 'do', 'record'],
    ['do'],
  ]);
  assert.deepEqual(batchSizes, [3, 1]);
  assert.deepEqual(delivered.toSorted(), ['finance', 'support']);
});

test('a failed second HTTP batch keeps the event pending without delivering first-batch decisions', async (t) => {
  const { batchSizes, delivered, evaluation } = await evaluateAndDeliver(t, [
    ['do', 'do', 'do'],
    null,
  ]);
  assert.deepEqual(batchSizes, [3, 1]);
  assert.equal(evaluation.status, 'pending');
  assert.deepEqual(delivered, []);
});
