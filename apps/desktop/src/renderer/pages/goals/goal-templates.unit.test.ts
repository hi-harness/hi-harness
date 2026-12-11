import assert from 'node:assert/strict';
import test from 'node:test';
import { goalTemplatePreview, isPublicRepoName } from './goal-templates.js';

test('repository input accepts owner/name without URLs, credentials or extra segments', () => {
  for (const value of ['octocat/Hello-World', 'hi-harness/.github', 'a/repo_1.2'])
    assert.ok(isPublicRepoName(value), value);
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
    'https://github.com/a/b',
    'user:secret@host/repo',
    '-owner/repo',
    'a'.repeat(40) + '/repo',
    'a/' + 'x'.repeat(101),
  ])
    assert.equal(isPublicRepoName(value), false, value);
});

test('the reviewed draft includes all four preview fields and fits the manual goal contract', () => {
  const repo = 'a'.repeat(39) + '/' + 'x'.repeat(100);
  for (const template of ['releases', 'stars'] as const) {
    const preview = goalTemplatePreview(template, repo);
    assert.equal(preview.details.length, 4);
    assert.ok(preview.details[0][1].includes(repo));
    assert.equal(preview.description, preview.details.map(([, detail]) => detail).join('\n'));
    assert.ok(preview.title.length > 0 && preview.title.length <= 100);
    assert.ok(preview.description.length <= 1600);
  }
  assert.notEqual(
    goalTemplatePreview('releases', repo).description,
    goalTemplatePreview('stars', repo).description,
  );
});
