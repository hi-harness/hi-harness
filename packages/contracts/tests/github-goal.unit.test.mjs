import assert from 'node:assert/strict';
import test from 'node:test';
import { githubGoalRepositorySchema } from '../dist/index.js';

test('GitHub goal starters normalize repository links and reject credentials and extra segments', () => {
  for (const value of ['octocat/Hello-World', 'hi-harness/.github', 'a/repo_1.2']) {
    assert.equal(githubGoalRepositorySchema.parse(value), value);
    assert.equal(githubGoalRepositorySchema.parse(' https://github.com/' + value + '/ '), value);
  }
  for (const value of [
    '',
    'repo',
    'a/',
    '/repo',
    'a/b/',
    'a/b/c',
    'a/..',
    'a/.',
    'a/b?token=x',
    'http://github.com/a/b',
    'https://github.com/a/b?token=private',
    'https://github.com/a/b/issues',
    'https://github.com/a/b//',
    'https://github.com.evil.example/a/b',
    'https://token@github.com/a/b',
    'https://github.com/a/..',
    'user:secret@host/repo',
    '-owner/repo',
    'a'.repeat(40) + '/repo',
    'a/' + 'x'.repeat(101),
  ])
    assert.equal(githubGoalRepositorySchema.safeParse(value).success, false, value);
});
