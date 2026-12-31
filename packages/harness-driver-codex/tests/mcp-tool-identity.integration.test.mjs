import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness } from '@hi-harness/harness-adapter';
import { CodexDriver } from '@hi-harness/harness-driver-codex';

test('Codex prefixes MCP tool names with the server identity for start and completion', async (t) => {
  const root = await mkdtemp(tmpdir() + '/hh-codex-mcp-identity-');
  const command = join(root, 'fixture.mjs');
  const calls = [
    {
      id: 'calendar-read',
      type: 'mcpToolCall',
      server: 'calendar',
      tool: 'Read',
      arguments: { path: '/work/SENTINEL' },
    },
    {
      id: 'ambiguous-read',
      type: 'mcpToolCall',
      tool: 'Read',
      arguments: { path: '/work/AMBIGUOUS_SENTINEL' },
    },
  ];
  await writeFile(
    command,
    `import { createInterface } from 'node:readline';
const calls = ${JSON.stringify(calls)};
let turn = 0;
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const reply = (result) => send({ id: message.id, result });
  if (message.method === 'initialize') reply({ userAgent: 'codex_cli_rs/0.166.0' });
  else if (message.method === 'thread/start') reply({ thread: { id: 'thread' } });
  else if (message.method === 'thread/unsubscribe') reply({});
  else if (message.method === 'turn/start') {
    const id = 'turn-' + (++turn);
    reply({ turn: { id } });
    send({ method: 'turn/started', params: { threadId: 'thread', turn: { id } } });
    for (const call of calls) {
      send({ method: 'item/started', params: {
        threadId: 'thread', turnId: id, item: { ...call, status: 'inProgress' },
      } });
      send({ method: 'item/completed', params: {
        threadId: 'thread', turnId: id, item: { ...call, status: 'completed', result: { ok: true } },
      } });
    }
    send({ method: 'item/completed', params: {
      threadId: 'thread', turnId: id, item: { id: 'answer', type: 'agentMessage', text: 'Done' },
    } });
    send({ method: 'turn/completed', params: {
      threadId: 'thread', turn: { id, status: 'completed' },
    } });
  }
});`,
  );
  const harness = new Harness(
    new CodexDriver({ command: process.execPath, commandArgs: [command], cwd: root }),
  );
  t.after(async () => {
    await harness.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const session = await harness.createConversation();
  const handle = harness.startRun(session.id, 'Synthetic MCP identity probe');
  const events = [];
  for await (const event of handle.events()) events.push(event);
  assert.equal((await handle.result).text, 'Done');
  const tools = events
    .filter((event) => event.type === 'tool.started' || event.type === 'tool.completed')
    .map(({ type, callId, name }) => ({ type, callId, name }));
  assert.deepEqual(tools, [
    { type: 'tool.started', callId: 'calendar-read', name: 'mcp__calendar__Read' },
    { type: 'tool.completed', callId: 'calendar-read', name: 'mcp__calendar__Read' },
    { type: 'tool.started', callId: 'ambiguous-read', name: 'mcpToolCall' },
    { type: 'tool.completed', callId: 'ambiguous-read', name: 'mcpToolCall' },
  ]);
  assert.ok(tools.every((event) => event.name !== 'Read'));
});
