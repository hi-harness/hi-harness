import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import test from 'node:test';
import { root, read } from '../core/files.mjs';

async function suite(t, filters, env = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'hh-eval-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, 'run');
  const command = [join(root, 'run.mjs')];
  const exec = promisify(execFile);
  await exec(process.execPath, [...command, 'suite', ...filters, '--parallel', '2', '--out', out], {
    env: { PATH: process.env.PATH, ...env },
    timeout: 90000,
  });
  const { stdout } = await exec(process.execPath, [...command, 'score', '--out', out], { env: {} });
  assert.equal(stdout, await readFile(join(out, 'report.json'), 'utf8'));
  return read(join(out, 'report.json'));
}

test('public Goal API, event inbox, attention and memory run offline and replay exactly', async (t) => {
  const report = await suite(t, ['--suite', 'offline']);
  assert.ok(report.trials.length > 0);
  assert.equal(report.counts.pass, report.trials.length);
  const delivered = report.metrics.find((m) => m.stage === 'event-delivery');
  assert.ok(delivered.TP > 0 && delivered.TN > 0);
  assert.ok(report.metrics.some((m) => m.scope === 'e2e' && m.stage === 'task' && m.TP));
  assert.ok(report.metrics.some((m) => m.stage === 'memory-recall' && m.TN));
});

test('public Event Judge uses a local provider and measures do, wait and record separately', async (t) => {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const buffer of req) raw += buffer;
    const { questions, state } = JSON.parse(raw);
    const payments = JSON.stringify(state).includes('new payments callback interface draft');
    const answers = Object.fromEntries(
      Object.keys(questions).map((id, i) => [
        id,
        { type: 'choice', choice: (i === 0) === payments ? 'do' : 'record' },
      ]),
    );
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ answers }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const report = await suite(t, ['--stage', 'event-judge'], {
    HH_EVAL_JEV_URL: 'http://127.0.0.1:' + server.address().port + '/judge',
  });
  assert.equal(report.metrics.find((m) => m.predicate === 'wait').precision, null);
  assert.ok(report.metrics.find((m) => m.predicate === 'do').TP > 0);
});

test('Main Goal adapter correlates the human turn and excludes unrelated usage', async (t) => {
  const { execute } = await import('../adapters/main-goal.mjs');
  let submitted = false;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const data of req) raw += data;
    const input = raw ? JSON.parse(raw) : null;
    const usage = { inputTokens: 21, outputTokens: 4 };
    const send = (value) => res.end(JSON.stringify(value));
    if (req.url.startsWith('/v1/goals?') && req.method === 'GET')
      return send({ items: submitted ? [{ goalId: 'new', title: 'R-42 release review' }] : [] });
    if (req.url === '/v1/chat/conversations/main' && req.method === 'POST')
      return send({ conversationId: 'thread' });
    if (req.url === '/v1/chat/conversations/thread/messages' && input?.text === 'Create a goal') {
      submitted = true;
      return send({ messages: [{ id: 'user', clientMessageId: input.clientMessageId }] });
    }
    if (req.url === '/v1/chat/conversations/thread')
      return send({
        runs: ['peer', 'user'].map((id) => ({
          trigger: { kind: 'human', messageId: id },
          status: 'succeeded',
          runId: id,
          endedAt: new Date().toISOString(),
        })),
      });
    if (req.url === '/v1/model-usage/operations')
      return send({
        hasMore: false,
        items: ['run:peer', 'run:user'].map((id) => ({
          id,
          usage,
          calls: [{ id: 'call', usage }],
        })),
      });
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const signal = new AbortController().signal;
  const { observation, usage } = await execute(
    {
      url: 'http://127.0.0.1:' + server.address().port,
      token: 'fixture',
      profileId: 'local',
      signal,
    },
    { text: 'Create a goal' },
    { window: { deadlineMs: 2000, observeUntilMs: 2000 }, signal, capture() {} },
  );
  assert.equal(observation.runId, 'user');
  assert.equal(observation.goals[0].goalId, 'new');
  assert.deepEqual(
    usage.operations.map((op) => op.id),
    ['run:user'],
  );
});
