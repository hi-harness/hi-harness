import { desktopConfigRoot } from '../../scripts/dev/distribution.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test(
  'native updater validates manifests and keeps checking with deduplicated notifications and shared settings state',
  { skip: process.platform !== 'darwin', timeout: 60_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'hh-release-check-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const contents = join(directory, 'ReleaseCheck.app', 'Contents');
    const binary = join(contents, 'MacOS', 'release-check');
    await mkdir(join(contents, 'MacOS'), { recursive: true });
    const exec = promisify(execFile);
    await exec(
      'xcrun',
      [
        'swiftc',
        'apps/desktop/native/DesktopLanguage.swift',
        'apps/desktop/native/DesktopUpdates.swift',
        'plugins/desktop/update/GitHubReleaseUpdate.swift',
        'apps/desktop/native/DesktopStorage.swift',
        'apps/desktop/native/RuntimeLog.swift',
        'apps/desktop/native/DesktopEdition.swift',
        'tests/desktop/native-desktop-updates.swift',
        '-o',
        binary,
      ],
      { signal: t.signal },
    );
    for (const canInstall of [false, true]) {
      await writeFile(
        join(contents, 'Info.plist'),
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.hh.release-check-test</string>
<key>CFBundleExecutable</key><string>release-check</string>
<key>HHSupportsInAppUpdates</key><${canInstall}/>
</dict></plist>`,
      );
      const result = await exec(
        binary,
        ['-hh.desktop.language', 'en', ...(canInstall ? ['--in-app-install'] : [])],
        {
          signal: t.signal,
          env: {
            ...process.env,
            HH_TEST_RELEASE_CONFIG: join(desktopConfigRoot, 'desktop-release.json'),
          },
        },
      );
      assert.match(result.stdout, /native release checks passed/);
      assert.match(result.stdout, /native background updates passed/);
      if (!canInstall) assert.match(result.stdout, /Open the installer to update manually/);
      console.log(result.stdout.trim());
    }
  },
);
