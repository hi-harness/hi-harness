import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { link, lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  allocateIdentifiedPrivateFile,
  identifyPrivateFile,
  privateFileAllocationReceipt,
  updatePrivateBytesFile,
} from '../../packages/fs/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const name = 'pa.sqlite';
const operationId = 'first-creation';
const segments = ['instances', 'test'];
const sidecars = ['pa.sqlite-wal'];
const hash = createHash('sha256')
  .update(JSON.stringify([name, operationId]))
  .digest('hex');
const mode = { mode: 0o600 };

test('a private update checks expiry after preparing its atomic replacement', async () => {
  const directory = await testDirectory('storage-replacement-');
  const layout = join(directory, 'db.json');
  await writeFile(layout, 'old', mode);
  await assert.rejects(
    updatePrivateBytesFile(
      layout,
      100,
      async () => Buffer.from('new'),
      () => {
        const temporary = readdirSync(directory).find((entry) => entry.endsWith('.tmp'));
        assert.ok(temporary);
        assert.equal(readFileSync(join(directory, temporary), 'utf8'), 'new');
        assert.equal(readFileSync(layout, 'utf8'), 'old');
        throw new Error('expired');
      },
    ),
    /expired/,
  );
  assert.equal(await readFile(layout, 'utf8'), 'old');
});

test('startup can recover a binary layout after its prior writer is killed', async (t) => {
  const directory = await testDirectory('storage-expired-lock-');
  const layout = join(directory, 'db.json');
  await writeFile(layout, 'old', mode);
  const entry = new URL('../../packages/fs/dist/index.js', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { updatePrivateBytesFile } from ${JSON.stringify(entry)};
       await updatePrivateBytesFile(process.argv[1], 100, () => {
         process.stdout.write('locked');
         return new Promise(() => setInterval(() => {}, 1000));
       });`,
      layout,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  t.after(() => child.kill());
  const closed = once(child, 'close');
  const locked = await Promise.race([
    once(child.stdout, 'data').then(([data]) => data.toString()),
    closed.then(() => 'exited'),
  ]);
  assert.equal(locked, 'locked');
  child.kill('SIGKILL');
  await closed;
  await updatePrivateBytesFile(layout, 100, async () => Buffer.from('recovered'));
  assert.equal(await readFile(layout, 'utf8'), 'recovered');
});

async function paths() {
  const root = await realpath(await testDirectory('storage-allocation-'));
  const directory = join(root, ...segments);
  const reservation = join(directory, `.allocation-${hash}`);
  await mkdir(reservation, { recursive: true, mode: 0o700 });
  return {
    root,
    directory,
    reservation,
    final: join(directory, name),
    marker: join(directory, `.${name}.ownership`),
    reservedFile: join(reservation, 'file'),
    reservedReceipt: join(reservation, 'receipt'),
  };
}

for (const interruptedAt of [
  'empty allocation',
  'partial receipt',
  'published receipt',
  'published target',
]) {
  test(`resume private allocation after ${interruptedAt}`, async () => {
    const files = await paths();
    await writeFile(files.reservedFile, '', mode);
    const reserved = await identifyPrivateFile(files.reservedFile);
    const identity = { location: files.final, fileKey: reserved.fileKey };
    const receipt = privateFileAllocationReceipt(operationId, identity);
    if (interruptedAt === 'partial receipt')
      await writeFile(files.reservedReceipt, receipt.slice(0, 20), mode);
    if (interruptedAt === 'published receipt' || interruptedAt === 'published target') {
      await writeFile(files.reservedReceipt, receipt, mode);
      await link(files.reservedReceipt, files.marker);
    }
    if (interruptedAt === 'published target') await link(files.reservedFile, files.final);

    const allocate = () =>
      allocateIdentifiedPrivateFile(files.root, segments, name, operationId, sidecars);
    assert.deepEqual(await allocate(), identity);
    assert.deepEqual(await allocate(), identity);
    assert.equal(await readFile(files.marker, 'utf8'), receipt);
    assert.equal((await lstat(files.final)).nlink, 1);
    assert.equal((await lstat(files.marker)).nlink, 1);
    await assert.rejects(lstat(files.reservation), { code: 'ENOENT' });
  });
}

test('keep an unrelated pre-existing destination and refuse a tampered reservation', async () => {
  const files = await paths();
  const allocate = () =>
    allocateIdentifiedPrivateFile(files.root, segments, name, operationId, sidecars);
  await writeFile(files.final, 'unrelated content', mode);
  await assert.rejects(allocate(), /storage_managed_instance_path_exists/);
  assert.equal(await readFile(files.final, 'utf8'), 'unrelated content');
  await rename(files.final, join(files.directory, 'unrelated'));
  await writeFile(files.reservedFile, '', mode);
  await writeFile(files.reservedReceipt, 'tampered', mode);
  await assert.rejects(allocate(), /receipt does not match/);
  await assert.rejects(lstat(files.final), { code: 'ENOENT' });
});

test('reopen a legacy allocation only with its original receipt and inode', async () => {
  const files = await paths();
  await writeFile(files.final, 'legacy content', mode);
  const identity = await identifyPrivateFile(files.final);
  await writeFile(files.marker, privateFileAllocationReceipt(operationId, identity), mode);
  assert.deepEqual(
    await allocateIdentifiedPrivateFile(files.root, segments, name, operationId, sidecars),
    identity,
  );
  await assert.rejects(
    allocateIdentifiedPrivateFile(files.root, segments, name, 'different-creation', sidecars),
    /receipt does not match/,
  );
  await rename(files.final, join(files.directory, 'legacy'));
  await writeFile(files.final, 'replacement', mode);
  await assert.rejects(
    allocateIdentifiedPrivateFile(files.root, segments, name, operationId, sidecars),
    /receipt does not match/,
  );
  assert.equal(await readFile(files.final, 'utf8'), 'replacement');
});
