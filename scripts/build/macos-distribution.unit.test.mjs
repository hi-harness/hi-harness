import assert from 'node:assert/strict';
import test from 'node:test';
import { macOSAppIdentity } from './macos-distribution.mjs';

test('public and employee installations keep distinct applications, preferences and data roots', () => {
  for (const [edition, sit, appName, bundleIdentifier, dataDirectoryName, artifactPrefix] of [
    ['public', false, 'hiharness', 'dev.hh.desktop.public', 'hiharness', 'hiharness'],
    ['public', true, 'hiharness-sit', 'dev.hh.desktop.public.sit', 'hiharness-sit', 'hiharness'],
    ['employee', false, 'hi harness', 'dev.hh.desktop', 'HH', 'HH'],
    ['employee', true, 'hi harness sit', 'dev.hh.desktop.sit', 'HH SIT', 'HH'],
  ]) {
    assert.deepEqual(macOSAppIdentity('@hh/distribution-' + edition, sit), {
      appName,
      bundleIdentifier,
      dataDirectoryName,
      artifactPrefix,
    });
  }
});
