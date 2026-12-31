// A deterministic RPC peer for transport failures that a healthy CLI cannot reproduce.
import { spawn } from 'node:child_process';
import { appendFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const [mode, log] = process.argv.slice(2);
if (process.argv.includes('--version')) {
  console.log('1.5.2');
  process.exit(0);
}
if (mode === 'ignore-term') process.on('SIGTERM', () => {});
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
let token = process.env.HH_PI_EXTENSION_TOKEN;
const call = async (method, data) => {
  const response = await fetch(process.env.HH_PI_EXTENSION_URL, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token },
    body: JSON.stringify({ method, data }),
  });
  return response.json();
};
const session = 'one';
let streaming = false;
let pending = [];
if (mode !== 'no-extension') {
  const bootstrap = await call('bootstrap');
  token = bootstrap.token;
  await call('ready', '1.5.2');
}
await writeFile(
  join(log, 'child'),
  JSON.stringify({ pid: process.pid, directory: process.env.PI_CODING_AGENT_DIR }),
);
for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line);
  await appendFile(join(log, 'commands'), cmd.type + '\n');
  const ok = (data) =>
    send({ id: cmd.id, type: 'response', command: cmd.type, success: true, data });
  const rejected = () =>
    send({
      id: cmd.id,
      type: 'response',
      command: cmd.type,
      success: false,
      error: 'Native command rejected',
    });
  const done = (text = 'done') => {
    streaming = false;
    send({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text }],
        stopReason: 'stop',
        usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2 },
      },
    });
    send({ type: 'agent_settled' });
  };
  switch (cmd.type) {
    case 'get_state':
      if (pending.length && mode === 'reject-steer-state') rejected();
      else ok({ sessionId: session, isStreaming: streaming, pendingMessageCount: pending.length });
      break;
    case 'set_model':
      if (mode === 'late-event') done();
      if (mode === 'reject-model')
        send({
          id: cmd.id,
          type: 'response',
          command: cmd.type,
          success: false,
          error: 'Model unavailable',
        });
      else ok({ id: cmd.modelId, provider: cmd.provider });
      break;
    case 'prompt':
      streaming = true;
      if (mode.endsWith('-inherited-output')) {
        // A helper keeps stdout open after the CLI goes away.
        spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3500)'], {
          stdio: ['ignore', 'inherit', 'ignore'],
          env: {},
        }).unref();
        if (mode === 'exit-inherited-output') process.exit(1);
      }
      if (mode === 'exit-before-ack') process.exit(1);
      const turn = await call('turn');
      if (mode === 'prompt-timeout') break;
      ok({ disposition: 'started' });
      if (mode === 'finish-inherited-output' || mode === 'partial-inherited-output') {
        if (mode === 'finish-inherited-output') done();
        else process.stdout.write('{"type":"message_end"');
        process.stdout.write('', () => process.exit(0));
        break;
      }
      if (mode === 'exit-after-ack') process.exit(1);
      if (mode === 'bad-event') send({ type: 'message_end' });
      if (mode === 'long-approval') {
        await call('approve', {
          runId: turn.id,
          id: 'call',
          name: 'write',
          input: { path: 'fixture' },
        });
      }
      if (mode === 'finish' || mode === 'long-approval') done();
      break;
    case 'abort':
      ok();
      if (mode === 'finish-during-abort') done();
      break;
    case 'steer':
      if (mode === 'steer-inherited-output') {
        ok({ disposition: 'queued' });
        done('x'.repeat(70000) + '-done');
        process.stdout.write('', () => process.exit(0));
        break;
      }
      pending.push(cmd.message);
      if (mode === 'steer-consumed') {
        setTimeout(() => {
          pending = [];
          send({ type: 'queue_update', steering: [], followUp: [] });
          done();
        }, 20);
      } else done();
      ok({ disposition: 'queued' });
      break;
    case 'clear_queue':
      if (mode === 'reject-steer-clear') {
        rejected();
        break;
      }
      ok({ steering: pending, followUp: [] });
      pending = [];
      break;
    default:
      ok();
  }
}
