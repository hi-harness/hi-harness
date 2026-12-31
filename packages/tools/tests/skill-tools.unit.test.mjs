import assert from 'node:assert/strict';
import test from 'node:test';
import { createSkillToolService } from '../dist/index.js';

test('only the host supplies search scope and a reader alone never advertises search', async () => {
  const context = {
    scope: { tenantId: 'local', accountId: 'a', agentId: 'default' },
    principalId: 'owner',
    requestId: 'r',
    traceId: 't',
  };
  const origin = { additionalSkillWorkspace: 'trusted' };
  const read = async () => 'guide';
  const invoke = (tools, input) =>
    tools.invoke(context, { callId: 'call', name: 'skills_search', origin, input });
  const reader = createSkillToolService({ read });
  assert.deepEqual(
    (await reader.list()).map((tool) => tool.name),
    ['skill'],
  );
  assert.deepEqual((await invoke(reader, {})).output, { error: 'unknown_tool' });

  const calls = [];
  const tools = createSkillToolService({
    read,
    search: async (...args) => {
      calls.push(args);
      return { items: [], total: 0 };
    },
  });
  assert.ok((await tools.list()).some((tool) => tool.name === 'skills_search'));
  for (const invalid of [
    { query: '  ' },
    { query: 'a'.repeat(129) },
    { offset: -1 },
    { offset: 0.5 },
    { workspace: 'elsewhere' },
    { additionalSkillWorkspace: 'other' },
    { path: 'SKILL.md' },
    { includeDisabled: true },
  ]) {
    assert.deepEqual(await invoke(tools, invalid), {
      callId: 'call',
      isError: true,
      output: { error: 'invalid_input' },
    });
  }
  assert.equal((await invoke(tools, {})).isError, false);
  assert.deepEqual((await invoke(tools, { query: ' release ', offset: 8 })).output, {
    items: [],
    total: 0,
  });
  assert.deepEqual(calls, [
    [context, '', 0, origin],
    [context, 'release', 8, origin],
  ]);
  assert.deepEqual(
    (
      await tools.invoke(context, {
        callId: 'read',
        name: 'skill',
        origin,
        input: { name: 'checklist' },
      })
    ).output,
    { content: 'guide' },
  );
});
