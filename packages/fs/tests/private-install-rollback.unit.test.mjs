import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installPrivateDirectory } from '../dist/index.js';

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
