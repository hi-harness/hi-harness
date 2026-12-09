import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { installPrivateDirectory, removeInterruptedPrivateInstalls } from '../dist/index.js';

for (const failure of ['prepare', 'publish']) {
  test('private installation retains previous files after ' + failure + ' failure', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'hh-private-install-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const target = join(directory, 'installed');
    await mkdir(target);
    await writeFile(join(target, 'marker'), 'previous');
    await assert.rejects(
      installPrivateDirectory(target, async (payload) => {
        if (failure === 'prepare') throw new Error('synthetic preparation failure');
        // Force publication to fail after the old target has been moved aside.
        await rm(payload, { recursive: true });
      }),
    );
    assert.equal(await readFile(join(target, 'marker'), 'utf8'), 'previous');
    assert.deepEqual(await readdir(directory), ['installed']);
  });
}

test('install cleanup removes abandoned scratch and preserves active staging and rollback data', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-private-install-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--input-type=module',
    '--eval',
    `import { mkdir, writeFile } from 'node:fs/promises';
     import { join } from 'node:path';
     import { installPrivateDirectory } from ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)};
     const directory = process.argv[1];
     await installPrivateDirectory(join(directory, 'interrupted'), async () => {
       const backup = '.download-' + process.pid + '-BACKUP';
       await mkdir(join(directory, backup, 'previous'), { recursive: true });
       await writeFile(join(directory, backup, 'previous', 'marker'), 'previous');
       console.log(backup);
       process.exit(0);
     });`,
    directory,
  ]);
  const backup = stdout.trim();
  assert.equal((await readdir(directory)).length, 2);

  const target = join(directory, 'installed');
  await installPrivateDirectory(target, async (payload) => {
    await removeInterruptedPrivateInstalls(directory);
    await writeFile(join(payload, 'marker'), 'current');
  });

  assert.equal(await readFile(join(target, 'marker'), 'utf8'), 'current');
  assert.deepEqual((await readdir(directory)).sort(), [backup, 'installed']);
  assert.equal(await readFile(join(directory, backup, 'previous', 'marker'), 'utf8'), 'previous');
});
