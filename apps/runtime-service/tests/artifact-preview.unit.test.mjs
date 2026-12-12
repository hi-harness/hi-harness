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
