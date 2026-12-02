import assert from 'node:assert/strict';
import test from 'node:test';
import { signMacOSCode } from './macos-sign.mjs';

const file = '/tmp/signing test/libvips-cpp.42.dylib';
const args = [
  '--force',
  '--options',
  'runtime',
  '--sign',
  'Developer ID Application: Test',
  '--timestamp',
];
const missingTimestamp = `${file}: A timestamp was expected but was not found.\n`;

function signingFixture(...results) {
  const calls = [];
  const waits = [];
  return {
    calls,
    waits,
    run(command, commandArgs) {
      calls.push([command, commandArgs]);
      assert.ok(results.length, 'Unexpected codesign call');
      return results.shift();
    },
    async wait(ms) {
      waits.push(ms);
    },
  };
}

test('retries only the current file with the original signing arguments and checks the result', async () => {
  const fixture = signingFixture(
    { status: 1, stderr: `${file}: replacing existing signature\n${missingTimestamp}` },
    { status: 1, stderr: missingTimestamp },
    { status: 0, stderr: '' },
    { status: 0, stderr: 'Timestamp=Nov 23, 2026\n' },
  );
  await signMacOSCode(file, args, fixture);
  assert.deepEqual(fixture.waits, [2000, 5000]);
  assert.deepEqual(fixture.calls, [
    ['/usr/bin/codesign', [...args, file]],
    ['/usr/bin/codesign', [...args, file]],
    ['/usr/bin/codesign', [...args, file]],
    ['/usr/bin/codesign', ['--display', '--verbose=4', file]],
  ]);
});

test('fails immediately for non-timestamp errors and for mixed diagnostics', async () => {
  for (const stderr of [
    'Developer ID Application: Test: no identity found\n',
    `${file}: errSecInternalComponent\n${missingTimestamp}`,
  ]) {
    const fixture = signingFixture({ status: 1, stderr });
    await assert.rejects(signMacOSCode(file, args, fixture), {
      message: `codesign failed (1): ${file}\n${stderr.trimEnd()}`,
    });
    assert.deepEqual(fixture.waits, []);
    assert.equal(fixture.calls.length, 1);
  }
});

test('fails when codesign exits successfully but the signature lacks a secure timestamp', async () => {
  const fixture = signingFixture(
    { status: 0, stderr: '' },
    { status: 0, stderr: 'Signed Time=Nov 23, 2026\n' },
  );
  await assert.rejects(signMacOSCode(file, args, fixture), /did not embed a secure timestamp/);
  assert.deepEqual(fixture.waits, []);
});

test('ad-hoc signing runs once without a timestamp check', async () => {
  const fixture = signingFixture({ status: 0, stderr: '' });
  await signMacOSCode(file, ['--sign', '-'], fixture);
  assert.deepEqual(fixture.calls, [['/usr/bin/codesign', ['--sign', '-', file]]]);
});
