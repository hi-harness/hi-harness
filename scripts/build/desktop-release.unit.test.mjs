import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { desktopReleaseForPackage } from './desktop-release.mjs';

test('local packages omit the GitHub updater configuration by default', () => {
  const release = {
    version: '0.3.24',
    build: 1,
    windowsRevision: 2,
    githubReleaseRepository: 'hi-harness/hi-harness',
  };

  assert.deepEqual(desktopReleaseForPackage(release, false), {
    version: '0.3.24',
    build: 1,
    windowsRevision: 2,
    manualUpdates: true,
  });
  assert.equal(desktopReleaseForPackage(release, true), release);
  assert.equal(release.githubReleaseRepository, 'hi-harness/hi-harness');
});

test('package selection preserves existing release feeds for other editions', () => {
  const release = {
    version: '0.3.24',
    build: 1,
    manifestURL: 'https://example.test/mac.json',
    windowsReleaseURL: 'https://example.test/windows.json',
  };

  assert.equal(desktopReleaseForPackage(release, false), release);
});

test('macOS packaging requires the environment opt-in even with an explicit GitHub release config', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-mac-release-gate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const releaseFile = join(directory, 'desktop-release.json');
  // Invalid fields stop the entry point before it builds or needs a signing identity.
  await writeFile(
    releaseFile,
    JSON.stringify({
      version: 'invalid',
      build: 1,
      githubReleaseRepository: 'invalid',
    }),
  );
  const env = {
    ...process.env,
    HH_DISTRIBUTION_FILE: 'distributions/public/distribution.json',
    HH_MACOS_ARCH: 'arm64',
  };
  delete env.HH_ENABLE_GITHUB_RELEASE_UPDATES;

  for (const identity of ['-', 'Developer ID Application: Fixture (1234567890)']) {
    const args = [
      fileURLToPath(new URL('./macos-app.mjs', import.meta.url)),
      directory,
      identity,
      'distributions/public/config/desktop-bundle.json',
      releaseFile,
    ];
    for (const [setting, error] of [
      [undefined, /Invalid desktop release version\/build/],
      ['0', /Invalid desktop release version\/build/],
      ['1', /Invalid GitHub Release update configuration/],
    ]) {
      const result = spawnSync(process.execPath, args, {
        encoding: 'utf8',
        env: setting === undefined ? env : { ...env, HH_ENABLE_GITHUB_RELEASE_UPDATES: setting },
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, error);
    }
  }
});
