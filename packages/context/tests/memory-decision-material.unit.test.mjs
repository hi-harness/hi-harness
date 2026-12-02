import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { compileDecisionContext, compileMemoryDecisionContext } from '../dist/index.js';
const fixture = JSON.parse(
  await readFile(new URL('../../../tests/fixtures/decision/input.json', import.meta.url), 'utf8'),
);

test('extra memory profile leaves the compiled routing context unchanged', async () => {
  const original = await compileDecisionContext(fixture);
  const withMemory = await compileDecisionContext({
    ...fixture,
    memory_profile: 'NEW_ENTERPRISE_COLLABORATORS',
  });
  assert.deepEqual(withMemory, original);
});

test('memory-only context excludes Goal data and states the frozen-routing boundary', async () => {
  const c = await compileMemoryDecisionContext({
    events: fixture.events,
    memory_profile: 'USER_PROFILE_REFERENCE',
  });
  assert.deepEqual(c.questions, []);
  assert.ok(!c.state.includes('routing_rules'));
  assert.ok(c.state.includes('【user_profile】\nUSER_PROFILE_REFERENCE'));
  assert.equal(c.memoryQuestions.length, fixture.events.length);
  assert.ok(
    c.memoryQuestions.every(
      (q) =>
        q.instructions.includes('不得改判或影响 do/wait') &&
        !q.instructions.includes('USER_PROFILE_REFERENCE'),
    ),
  );
});
