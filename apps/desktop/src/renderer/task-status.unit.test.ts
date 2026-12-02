import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesTaskFilter } from './task-status.js';

test('needs-me includes unfinished human work and agent tasks waiting for a decision', () => {
  const tasks = [
    { id: 'decide', worker: 'agent', state: 'awaiting_confirmation' },
    { id: 'delegate', worker: 'agent', state: 'in_progress' },
    { id: 'mine', worker: 'human', state: 'open' },
    { id: 'history', worker: 'human', state: 'done' },
  ] as const;
  assert.deepEqual(
    tasks.filter((task) => matchesTaskFilter(task, 'needs_me')).map((task) => task.id),
    ['decide', 'mine'],
  );
});
