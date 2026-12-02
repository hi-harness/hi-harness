import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { prepareMemoryBatches, memoryInputFromHistory } from '../dist/generation.js';

const fixture = JSON.parse(
  await readFile(new URL('../../../tests/fixtures/memory/input.json', import.meta.url), 'utf8'),
);
const config = { model: 'fixture', contextWindow: 128000 };

test('budgets split long sources without dropping Unicode, dates or short corrections', async () => {
  const input = structuredClone(fixture);
  input.events[0].text = '2026-11-12 😀 不要删除。'.repeat(9000);
  const contextWindow = 56_000;
  const { batches } = await prepareMemoryBatches(input, { ...config, contextWindow });
  assert.ok(batches.length > 1);
  assert.ok(
    batches.every(
      (b) =>
        b.inputTokenUpperBound <= contextWindow - 8192 - 1024 && b.inputTokenUpperBound < 100000,
    ),
  );
  const fragments = batches.flatMap((b) => b.sources).filter((s) => s.sourceId === 'event:meeting');
  assert.equal(fragments.map((s) => s.text).join(''), input.events[0].text);
  assert.ok(batches.flatMap((b) => b.sources).some((s) => s.text === '取消了，改成下周一。'));
});

test('only exact source duplicates and empty content are removed, conflicting IDs fail', async () => {
  const input = structuredClone(fixture);
  input.events.push(structuredClone(input.events[0]));
  input.events.push({ ...input.events[0], sourceId: 'empty', text: '  ' });
  const prepared = await prepareMemoryBatches(input, config);
  assert.equal(prepared.filtered, 2);
  input.events[1].text = '不同内容';
  await assert.rejects(prepareMemoryBatches(input, config), /conflicting_source_id/);
  const largeEnvironment = structuredClone(fixture);
  largeEnvironment.environment.user = '背景'.repeat(40000);
  await assert.rejects(
    prepareMemoryBatches(largeEnvironment, { ...config, contextWindow: 40000 }),
    /environment_exceeds_budget/,
  );
});

test('public history conversion preserves unknown outcomes and refuses partial snapshots', () => {
  const snapshot = {
    cursor: '1',
    conversations: [{ conversationId: 'c' }],
    messages: [
      {
        messageId: 'm',
        conversationId: 'c',
        seq: 1,
        role: 'assistant',
        text: '完成了',
        createdAt: fixture.environment.now,
        originRunId: 'r',
      },
    ],
    turns: [{ runId: 'r', state: 'failed', outcomeUnconfirmed: true }],
  };
  assert.equal(
    memoryInputFromHistory(fixture.environment, [], snapshot).sessions[0].messages[0].outcome,
    'unknown',
  );
  assert.throws(
    () => memoryInputFromHistory(fixture.environment, [], { ...snapshot, hasEarlier: true }),
    /incomplete_history/,
  );
});
