import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { identifyPrivateFile } from '@hh/fs';
import { storageCleanupTargetAvailable } from '../../packages/storage/dist/cleanup.js';
import { createManagedStorageLayout } from '../../packages/storage/dist/layout.js';
import {
  persistStorageRetirement,
  readRetiredStorage,
} from '../../packages/storage/dist/retirement.js';
import { testDirectory } from '../support/test-directory.mjs';

const hourMs = 60 * 60 * 1000;

function instance(id, formatVersion) {
  return {
    id,
    type: 'standard',
    format: 'sqlite',
    formatVersion,
    formatComment: 'SQLite fixture',
    config: {},
  };
}

test('recognize both historical SQLite retirement IDs without changing the recorded instance', () => {
  const revision = { expectedRevision: 2, retiredRevision: 3, operationId: 'retire-fixture' };
  for (const version of [1, 2]) {
    for (const prefix of ['', 'v']) {
      const id = `standard-sqlite-${prefix}${version}-001`;
      const { config: _, ...record } = instance(id, version);
      const retired = { ...record, ...revision };
      assert.deepEqual(readRetiredStorage(retired), retired);
      assert.throws(
        () => readRetiredStorage({ ...retired, formatVersion: version === 1 ? 2 : 1 }),
        /Retired storage instance ID does not match its format/,
      );
    }
  }
  for (const [id, fields] of [
    ['standard-sqlite-v1-000', {}],
    ['auxiliary-sqlite-v1-001', { type: 'auxiliary' }],
    ['standard-custom-v1-001', { format: 'custom' }],
  ]) {
    const { config: _, ...record } = instance(id, 1);
    assert.throws(
      () => readRetiredStorage({ ...record, ...revision, ...fields }),
      /Retired storage instance ID does not match its format/,
    );
  }
});

test('retain only the scheduled source for 72 hours after its actual retirement', async (t) => {
  const dataRoot = await testDirectory('retirement-boundaries-');
  const source = instance('standard-sqlite-v1-001', 1);
  const primary = instance('standard-sqlite-v2-001', 2);
  const unrelated = instance('standard-sqlite-1-003', 1);
  const sourcePath = join(dataRoot, 'old-source.sqlite');
  const unrelatedPath = join(dataRoot, 'unrelated.sqlite');
  await Promise.all([
    writeFile(sourcePath, 'former primary', { mode: 0o600 }),
    writeFile(unrelatedPath, 'separate instance', { mode: 0o600 }),
  ]);
  const [identity, unrelatedIdentity] = await Promise.all([
    identifyPrivateFile(sourcePath),
    identifyPrivateFile(unrelatedPath),
  ]);
  const cleanupProof = { config: source.config, identity };
  const { layout, retire } = createManagedStorageLayout(dataRoot);
  const cutoverAt = Date.now();
  let now = cutoverAt + 24 * hourMs - 1;
  t.mock.method(Date, 'now', () => now);
  const schedule = {
    operationId: 'retire-migrated-source',
    targetId: source.id,
    expectedRevision: 1,
    retireAt: cutoverAt + 24 * hourMs,
    cleanupProof,
  };
  const unrelatedSchedule = {
    operationId: 'unrelated-retirement',
    targetId: unrelated.id,
    expectedRevision: 1,
    retireAt: cutoverAt + 48 * hourMs,
  };
  // Load an already published mixed-version layout, as on a Runtime restart.
  await writeFile(
    join(dataRoot, 'db.json'),
    JSON.stringify({
      configRevision: 2,
      primaryStorageId: primary.id,
      activeStorages: [source, primary, unrelated],
      synchronousStorageIds: [source.id, primary.id, unrelated.id],
      synchronousStorageIdentities: { [source.id]: identity, [unrelated.id]: unrelatedIdentity },
      scheduledRetirements: [schedule, unrelatedSchedule],
    }),
    { mode: 0o600 },
  );
  const request = { ...schedule, expectedRevision: 2 };
  const retireSource = () =>
    persistStorageRetirement(layout, retire, primary.id, request, async () => undefined);

  await assert.rejects(retireSource(), /storage_retirement_in_progress/);
  const before = await layout.read();
  assert.equal(before.synchronousStorageIds.includes(source.id), true);
  assert.equal(storageCleanupTargetAvailable(before, source.id), false);
  assert.equal(storageCleanupTargetAvailable(before, 'standard-sqlite-v1-009'), false);

  // The Runtime can be stopped when the deadline passes. Retention starts when it commits
  // the retirement, keeping the full window even when processing the overdue schedule.
  now = cutoverAt + 30 * hourMs;
  const retired = await retireSource();
  const after = await layout.read();
  assert.deepEqual(after.activeStorages, [primary, unrelated]);
  assert.deepEqual(after.synchronousStorageIds, [primary.id, unrelated.id]);
  assert.deepEqual(after.retiredStorages, [retired]);
  assert.deepEqual(after.synchronousStorageIdentities, { [unrelated.id]: unrelatedIdentity });
  assert.deepEqual(after.scheduledRetirements, [unrelatedSchedule]);
  assert.deepEqual(retired.cleanupProof, cleanupProof);
  assert.equal(retired.cleanupNotBefore, now + 72 * hourMs);

  now = retired.cleanupNotBefore - 1;
  assert.equal(storageCleanupTargetAvailable(after, source.id), false);
  now++;
  assert.equal(storageCleanupTargetAvailable(after, source.id), true);
  assert.equal(storageCleanupTargetAvailable(after, primary.id), false);
  assert.equal(storageCleanupTargetAvailable(after, unrelated.id), false);
  assert.equal(
    storageCleanupTargetAvailable(
      { ...after, retiredStorages: [{ ...retired, cleanupProof: undefined }] },
      source.id,
    ),
    false,
  );
  assert.equal(await readFile(sourcePath, 'utf8'), 'former primary');
  assert.equal(await readFile(unrelatedPath, 'utf8'), 'separate instance');
});
