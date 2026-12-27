import { artifactItems, previewArtifactFile } from '../dist/bootstrap/artifacts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('only absolute paths and credential-free web links can represent a file', () => {
  const items = (ref) => artifactItems({ artifacts: [{ title: 'report', type: 'auto', ref }] });
  for (const ref of [
    '../report.md',
    'https://user:password@example.test/report.md',
    'file:///private/report.md',
  ]) {
    assert.throws(() => items(ref), { code: 'invalid_request' });
  }
  assert.equal(items('https://example.test/report.md')[0].url, 'https://example.test/report.md');
});

test('artifact preview refuses outside files, including a symlink through the authorized root', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-preview-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'workspace');
  await mkdir(root);
  const outside = join(directory, 'private.md');
  await writeFile(outside, 'private content');
  const folder = join(root, 'linked');
  await symlink(directory, folder, process.platform === 'win32' ? 'junction' : 'dir');
  const link = join(folder, 'private.md');
  for (const path of [link, outside]) {
    const result = await previewArtifactFile(root, path);
    assert.equal(result.kind, 'unavailable');
    assert.doesNotMatch(JSON.stringify(result), /private content/);
  }
});

test('image preview returns the original bytes and matching MIME type', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-preview-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const image = join(directory, 'report.png');
  await writeFile(image, Buffer.from([1, 2, 3]));
  assert.deepEqual(await previewArtifactFile(directory, image), {
    kind: 'image',
    mimeType: 'image/png',
    base64: 'AQID',
  });
});

test('artifact preview resolves symlinked workspace root aliases while still blocking escape', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-preview-alias-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const actualRoot = join(directory, 'actual');
  await mkdir(actualRoot);
  const aliasRoot = join(directory, 'alias');
  await symlink(actualRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const canonicalActual = await realpath(actualRoot);
  const inside = join(canonicalActual, 'sidechat-report.md');
  await writeFile(inside, '# Sidechat OK');
  assert.deepEqual(await previewArtifactFile(aliasRoot, inside), {
    kind: 'markdown',
    content: '# Sidechat OK',
  });
  const outside = join(directory, 'secret.md');
  await writeFile(outside, 'secret');
  assert.equal((await previewArtifactFile(aliasRoot, outside)).kind, 'unavailable');
});

test('artifact preview allows authorized owned Goal HTML files from Main while rejecting unowned goals and symlinks', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-preview-goal-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const mainRoot = join(directory, 'workspace', 'main');
  const goalsRoot = join(directory, 'goals');
  const ownedIssueDir = join(goalsRoot, 'goal-owned', 'note', 'issues');
  const foreignIssueDir = join(goalsRoot, 'goal-foreign', 'note', 'issues');
  await mkdir(mainRoot, { recursive: true });
  await mkdir(ownedIssueDir, { recursive: true });
  await mkdir(foreignIssueDir, { recursive: true });

  const ownedHtml = join(ownedIssueDir, '2026-12-23-news.html');
  const foreignHtml = join(foreignIssueDir, '2026-12-23-news.html');
  const outsideHtml = join(directory, 'outside.html');
  await writeFile(ownedHtml, '<!doctype html><html><body>Owned Daily Brief</body></html>');
  await writeFile(foreignHtml, '<!doctype html><html><body>Foreign Secret</body></html>');
  await writeFile(outsideHtml, '<!doctype html><html><body>Host Secret</body></html>');
  const symlinkedHtml = join(ownedIssueDir, 'escaped.html');
  await symlink(outsideHtml, symlinkedHtml);

  const ownedGoals = {
    goalsRoot,
    isOwnedGoal: async (goalId) => goalId === 'goal-owned',
  };

  const ok = await previewArtifactFile(mainRoot, ownedHtml, undefined, ownedGoals);
  assert.deepEqual(ok, {
    kind: 'html',
    content: '<!doctype html><html><body>Owned Daily Brief</body></html>',
  });

  for (const blockedPath of [foreignHtml, symlinkedHtml, outsideHtml]) {
    const res = await previewArtifactFile(mainRoot, blockedPath, undefined, ownedGoals);
    assert.equal(res.kind, 'unavailable');
    assert.equal(res.reasonCode, 'invalid_path');
    assert.doesNotMatch(JSON.stringify(res), /Secret/);
  }
});

test('artifact preview rejects a symlink inside an owned Goal pointing to a sibling unowned Goal', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-preview-goal-sibling-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const mainRoot = join(directory, 'workspace', 'main');
  const goalsRoot = join(directory, 'goals');
  const ownedIssueDir = join(goalsRoot, 'goal-owned', 'note', 'issues');
  const siblingGoalDir = join(goalsRoot, 'unowned-goal');
  await mkdir(mainRoot, { recursive: true });
  await mkdir(ownedIssueDir, { recursive: true });
  await mkdir(siblingGoalDir, { recursive: true });

  const siblingSecret = join(siblingGoalDir, 'secret.html');
  await writeFile(siblingSecret, '<!doctype html><html><body>Sibling Goal Secret</body></html>');

  const crossGoalSymlink = join(ownedIssueDir, 'peek-sibling.html');
  await symlink(join('..', '..', '..', 'unowned-goal', 'secret.html'), crossGoalSymlink);

  const symlinkedOwnedGoal = join(goalsRoot, 'goal-symlinked');
  await symlink(
    siblingGoalDir,
    symlinkedOwnedGoal,
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  const ownedGoals = {
    goalsRoot,
    isOwnedGoal: async (goalId) => goalId === 'goal-owned' || goalId === 'goal-symlinked',
  };

  for (const blockedPath of [crossGoalSymlink, join(symlinkedOwnedGoal, 'secret.html')]) {
    const res = await previewArtifactFile(mainRoot, blockedPath, undefined, ownedGoals);
    assert.equal(res.kind, 'unavailable');
    assert.equal(res.reasonCode, 'invalid_path');
    assert.doesNotMatch(JSON.stringify(res), /Sibling Goal Secret/);
  }
});
