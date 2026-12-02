import { waitOpenClaw } from './openclaw-fixture.mjs';
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { generateKeyPairSync, createHash, randomUUID } from 'node:crypto';
const { Harness, OpenClawDriver } = await import(
  process.env.HH_ADAPTER_MODULE ?? './driver-fixture.mjs'
);
const enabled = process.env.HH_NATIVE_OPENCLAW === '1';
const evidence = process.env.HH_EVIDENCE_DIR ? resolve(process.env.HH_EVIDENCE_DIR) : undefined;
let root, child, provider, h, driver, url, runtime;
const responses = [];
const reviews = [];
let finishSteeringStream;
const steerMarker = 'NATIVE_STEER_' + randomUUID();
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((r) => child.once('exit', r));
  process.kill(-child.pid, 'SIGTERM');
  const force = setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
  }, 2500);
  await exited;
  clearTimeout(force);
}
before(
  async () => {
    if (!enabled) return;
    if (evidence) await mkdir(evidence, { recursive: true });
    root = await mkdtemp((evidence ?? tmpdir()) + '/hh-openclaw-controls-');
    provider = createServer(async (request, response) => {
      const input = [];
      for await (const chunk of request) input.push(chunk);
      const body = JSON.parse(Buffer.concat(input).toString());
      const user = body.messages.findLast((message) => message.role === 'user');
      const contents = JSON.stringify(body.messages);
      const mode = contents.includes('steer-case')
        ? 'steer'
        : JSON.stringify(user?.content).includes('baseline')
          ? 'baseline'
          : 'cancel';
      const record = { mode, closed: false, finished: false };
      responses.push(record);
      response.once('close', () => {
        record.closed = true;
      });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta, finish = null) =>
        response.write(
          'data: ' +
            JSON.stringify({
              id: 'fixture',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'fixture',
              choices: [{ index: 0, delta, finish_reason: finish }],
            }) +
            '\n\n',
        );
      send({ role: 'assistant', content: 'NATIVE_STREAM_STARTED\n' });
      if (mode === 'steer') {
        if (contents.includes(steerMarker)) {
          record.steeringObserved = true;
          send({ content: steerMarker });
          send({}, 'stop');
          record.finished = true;
          response.end('data: [DONE]\n\n');
        } else {
          record.steeringObserved = false;
          finishSteeringStream = () => {
            send({}, 'stop');
            record.finished = true;
            response.end('data: [DONE]\n\n');
          };
        }
        return;
      }
      const chunks = mode === 'baseline' ? 3 : 25;
      for (let i = 0; i < chunks && !response.destroyed; i++) {
        await new Promise((r) => setTimeout(r, 200));
        if (!response.destroyed) send({ content: 'chunk_' + i + '\n' });
      }
      if (!response.destroyed) {
        send({ content: 'NATIVE_STREAM_FINISHED' });
        send({}, 'stop');
        record.finished = true;
        response.end('data: [DONE]\n\n');
      }
    });
    await new Promise((r) => provider.listen(0, '127.0.0.1', r));
    const socket = createSocket();
    await new Promise((r) => socket.listen(0, '127.0.0.1', r));
    const port = socket.address().port;
    await new Promise((r) => socket.close(r));
    url = 'http://127.0.0.1:' + port;
    const config = {
      logging: { file: root + '/gateway.log' },
      gateway: {
        mode: 'local',
        bind: 'loopback',
        port,
        auth: { mode: 'token', token: 'synthetic-controls' },
      },
      plugins: { slots: { memory: 'none' } },
      agents: {
        defaults: {
          workspace: root + '/workspace',
          skipBootstrap: true,
          model: { primary: 'fixture/fixture' },
        },
      },
      models: {
        providers: {
          fixture: {
            api: 'openai-completions',
            baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
            apiKey: 'synthetic',
            models: [
              {
                id: 'fixture',
                name: 'fixture',
                contextWindow: 32768,
                maxTokens: 1024,
                input: ['text'],
              },
            ],
          },
        },
      },
      tools: { profile: 'minimal' },
      skills: { allowBundled: [] },
      cron: { enabled: false },
    };
    await writeFile(root + '/config.json', JSON.stringify(config), { mode: 0o600 });
    child = spawn(
      process.env.HH_OPENCLAW_COMMAND ?? 'openclaw',
      ['gateway', '--allow-unconfigured'],
      {
        cwd: root,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          OPENCLAW_STATE_DIR: root + '/state',
          OPENCLAW_CONFIG_PATH: root + '/config.json',
          OPENCLAW_DISABLE_BONJOUR: '1',
          OPENCLAW_EXEC_SHELL_SNAPSHOT: '0',
          OPENCLAW_NO_RESPAWN: '1',
          OPENCLAW_SKIP_CHANNELS: '1',
        },
      },
    );
    child.stdout.resume();
    child.stderr.resume();
    await waitOpenClaw(child, 'http://127.0.0.1:' + port);
    const keys = generateKeyPairSync('ed25519');
    const deviceIdentity = {
      deviceId: createHash('sha256')
        .update(keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))
        .digest('hex'),
      publicKeyPem: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      privateKeyPem: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    };
    h = new Harness(
      (driver = new OpenClawDriver({
        url: url.replace('http:', 'ws:'),
        token: 'synthetic-controls',
        deviceIdentity,
        timeoutMs: 90000,
      })),
    );
    runtime = await h.describe();
    assert.equal(runtime.availability, 'ready');
    assert.equal(runtime.capabilities.interrupt, true);
    assert.equal(runtime.capabilities.steer, true);
  },
  { timeout: 150000 },
);
test(
  'native OpenClaw steer reaches the next model boundary and preserves the original Run result identity',
  { skip: !enabled, timeout: 120000 },
  async () => {
    const session = await h.createConversation();
    const run = h.startRun(session.id, 'Synthetic steer-case: wait for an additional instruction.');
    const accepted = await run.accepted;
    let control;
    try {
      for await (const event of run.events()) {
        if (!control && (event.type === 'text.delta' || event.type === 'text.replace')) {
          control = await h.steer(run.id, 'Replace the final answer with exactly ' + steerMarker);
          assert.equal(control.status, 'accepted');
          assert.equal(control.disposition, 'current-or-next-turn');
          assert.ok(control.nativeInputId && control.nativeInputId !== accepted.nativeRunId);
          finishSteeringStream();
        }
      }
      const result = await run.result;
      assert.equal(result.status, 'completed');
      assert.equal(result.nativeId, accepted.nativeRunId);
      assert.ok(result.text.includes(steerMarker), JSON.stringify(result));
      const observed = responses.filter((entry) => entry.mode === 'steer');
      assert.equal(observed.length, 2);
      assert.equal(observed[1].steeringObserved, true);
      const bound = await driver.client.request('sessions.resolve', {
        sessionId: session.nativeId,
      });
      const history = await driver.client.request('chat.history', {
        sessionKey: bound.key,
        limit: 100,
      });
      assert.ok(JSON.stringify(history.messages).includes(steerMarker));
      reviews.push({
        scenario: 'steer',
        session,
        accepted,
        control,
        result,
        automatedChecksPassed: true,
      });
      await assert.rejects(h.steer(run.id, 'too late'), /ended/);
      await h.closeSession(session.id);
    } finally {
      finishSteeringStream?.();
    }
  },
);
after(async () => {
  if (!enabled) return;
  await h?.dispose();
  if (provider) {
    provider.closeAllConnections();
    await new Promise((r) => provider.close(r));
  }
  if (evidence && root) {
    await writeFile(
      root + '/review.json',
      JSON.stringify(
        {
          url,
          root,
          reviews,
          runtime,
          uiReviewed: false,
          model: 'synthetic OpenAI Completions stream',
          servicePid: child?.pid,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    process.once('SIGINT', async () => {
      await stop();
      process.exit();
    });
    process.once('SIGTERM', async () => {
      await stop();
      process.exit();
    });
  } else {
    await stop();
    if (root) await rm(root, { recursive: true, force: true });
  }
});

test(
  'native OpenClaw controlled stream delivers increments before completion',
  { skip: !enabled, timeout: 120000 },
  async () => {
    const mode = 'baseline';
    const session = await h.createConversation(),
      run = h.startRun(session.id, 'Synthetic streaming baseline.');
    const events = [];
    for await (const event of run.events()) events.push(event);
    const result = await run.result;
    const review = { scenario: mode, session, result, automatedChecksPassed: false };
    reviews.push(review);
    assert.equal(result.status, 'completed');
    assert.ok(
      result.text.includes('NATIVE_STREAM_FINISHED'),
      JSON.stringify({ result, responses }),
    );
    assert.ok(events.filter((event) => event.type === 'text.delta').length > 1);
    assert.equal(responses.filter((response) => response.mode === mode).length, 1);
    review.automatedChecksPassed = true;
    await h.closeSession(session.id);
  },
);
test(
  'native OpenClaw Run ID interrupt closes the model stream before the final marker',
  { skip: !enabled, timeout: 120000 },
  async () => {
    const mode = 'cancel';
    const session = await h.createConversation(),
      run = h.startRun(session.id, 'Synthetic stop while still generating.');
    const receipt = await run.accepted;
    let control;
    for await (const event of run.events())
      if (!control && event.type === 'text.delta') control = await h.interrupt(run.id);
    const result = await run.result;
    const deadline = Date.now() + 3000;
    while (
      responses.some((record) => record.mode === mode && !record.closed) &&
      Date.now() < deadline
    )
      await new Promise((r) => setTimeout(r, 50));
    const bound = await driver.client.request('sessions.resolve', { sessionId: session.nativeId });
    const history = await driver.client.request('chat.history', {
      sessionKey: bound.key,
      limit: 100,
    });
    const transcript = JSON.stringify(history.messages);
    const review = {
      scenario: mode,
      session,
      receipt,
      control,
      result,
      upstream: structuredClone(responses.filter((response) => response.mode === mode)),
      automatedChecksPassed: false,
    };
    reviews.push(review);
    assert.equal(control?.status, 'accepted');
    assert.equal(result.status, 'cancelled');
    assert.ok(
      review.upstream.length === 1 && review.upstream[0].closed && !review.upstream[0].finished,
      'native cancellation must close upstream before stream completion',
    );
    assert.ok(
      !transcript.includes('NATIVE_STREAM_FINISHED'),
      'native conversation must not contain the ungenerated marker',
    );
    review.automatedChecksPassed = true;
    await h.closeSession(session.id);
  },
);
