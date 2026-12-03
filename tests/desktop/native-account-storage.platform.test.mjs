import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test(
  'native desktop restores and clears its private file session without persisting configured credentials',
  { skip: process.platform !== 'darwin', timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-desktop-identity-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const run = promisify(execFile);
    const binary = join(root, 'identity-check');
    await run(
      'xcrun',
      [
        'swiftc',
        'apps/desktop/native/DesktopIdentity.swift',
        'tests/desktop/native-desktop-identity.swift',
        '-o',
        binary,
      ],
      { signal: t.signal },
    );
    const result = await run(binary);
    assert.match(
      result.stdout,
      /native file persistence, logout, isolation and local credential rotation passed/,
    );
  },
);
