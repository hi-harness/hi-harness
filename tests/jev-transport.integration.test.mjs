import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { DecidedEventsBatchSchema } from '../packages/contracts/dist/index.js';
import { compileDecisionContext } from '../packages/context/dist/index.js';
import { createEventDecisionService } from '../packages/events/dist/index.js';
import { createJevDecisionProvider } from '../plugins/decisions/jev/dist/index.js';

const fixture = JSON.parse(
  await readFile(new URL('./fixtures/decision/input.json', import.meta.url), 'utf8'),
);
const sample = () => structuredClone(fixture);
const choices = ['do', 'wait', 'record', 'record'];
const answerBody = () => ({
  model: 'jev-latest',
  answers: Object.fromEntries(
    choices.map((choice, index) => [
      `q${index}`,
      {
        type: 'choice',
        choice,
        confidence: 0.9,
        probabilities: { [choice]: 0.9 },
      },
    ]),
  ),
  usage: { input_tokens: 100, output_tokens: 0 },
});

async function serverFor(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = {
      headers: req.headers,
      path: req.url,
      body: JSON.parse(Buffer.concat(chunks).toString()),
    };
    requests.push(request);
    handler(request, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { endpoint: `http://127.0.0.1:${server.address().port}/custom/decision`, requests };
}

function respond(res, body = answerBody()) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

test('real HTTP transport maps all tags to the original event, target and receive time', async (t) => {
  const server = await serverFor(t, (_, res) => respond(res));
  const provider = createJevDecisionProvider({ endpoint: server.endpoint, token: 'test-token' });
  const result = await createEventDecisionService(provider).decide(sample());
  assert.equal(result.status, 'decided');
  assert.equal(server.requests.length, 1);
  const request = server.requests[0];
  assert.equal(request.path, '/custom/decision');
  assert.equal(request.headers.authorization, 'Bearer test-token');
  assert.deepEqual(Object.keys(request.body).sort(), ['model', 'questions', 'state']);
  assert.equal(request.body.model, 'jev-latest');
  assert.equal(request.body.state, (await compileDecisionContext(fixture)).state);
  assert.deepEqual(Object.keys(request.body.questions), ['q0', 'q1', 'q2', 'q3']);
  for (const question of Object.values(request.body.questions)) {
    assert.equal(question.type, 'choice');
    assert.deepEqual(Object.keys(question.criteria), ['do', 'wait', 'record']);
    assert.match(question.criteria.do, /merits immediate delivery/);
    assert.match(question.criteria.wait, /Retain it pending further information/);
    assert.match(question.criteria.record, /no independent action for this conversation/);
  }
  assert.deepEqual(
    result.batch.events.map(({ decision_result }) => decision_result.tag),
    choices,
  );
  for (const entry of result.batch.events) {
    const original = fixture.events.find(
      ({ event }) => event.request_id === entry.event.request_id,
    );
    assert.deepEqual(entry.event, original.event);
    assert.equal(entry.receive_timestamp, original.receive_timestamp);
  }
  assert.deepEqual(DecidedEventsBatchSchema.parse(result.batch), result.batch);
});
