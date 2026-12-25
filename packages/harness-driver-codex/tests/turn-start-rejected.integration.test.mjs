import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Harness } from '@hi-harness/harness-adapter';
import { CodexDriver } from '@hi-harness/harness-driver-codex';

// Regression test for #611: a rejected turn/start must not wedge the side
// chat. The fixture rejects the first turn/start with a request error
// (-32602, no result), which proves the turn never started, then accepts
// the next one. The second message must reach Codex and complete.
test('Codex side chat recovers after a rejected turn/start', async (t) => {
  const root = await mkdtemp(tmpdir() + '/hh-turn-start-rejected-');
  const command = root + '/fixture.mjs';
  await writeFile(
    command,
    `import { createInterface } from 'node:readline';
let turnStarts = 0;
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  const reply = result => send({ id: m.id, result });
  if (m.method === 'initialize') reply({ userAgent: 'codex_cli_rs/0.166.0' });
  else if (m.method === 'thread/start') reply({ thread: { id: 'thread' } });
  else if (m.method === 'thread/unsubscribe') reply({});
  else if (m.method === 'turn/start') {
    if (turnStarts++ === 0) {
      send({ id: m.id, error: { code: -32602, message: 'invalid thread id' } });
      return;
    }
    const id = 'turn-' + turnStarts;
    reply({ turn: { id } });
    send({ method: 'turn/started', params: { threadId: 'thread', turn: { id } } });
    send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id, status: 'completed' } } });
  }
});`,
  );
  const h = new Harness(
    new CodexDriver({ command: process.execPath, commandArgs: [command], cwd: root }),
  );
  t.after(async () => {
    await h.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const session = await h.createConversation();

  const rejected = await h.run(session.id, 'first message');
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.failureReason, 'runtime_rejected');
  assert.equal(h.getSession(session.id).outcomeUnknown, false);

  const recovered = await h.run(session.id, 'second message');
  assert.equal(recovered.status, 'completed');
  assert.equal(h.getSession(session.id).outcomeUnknown, false);
});
