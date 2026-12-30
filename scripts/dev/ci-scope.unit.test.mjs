import assert from 'node:assert/strict';
import test from 'node:test';
import { checksFor } from './ci-scope.mjs';

test('CI selects the union of checks for the changed paths', () => {
  const flags = (paths) => {
    const { drivers, ...checks } = checksFor(paths);
    return [...Object.keys(checks).filter((key) => checks[key]), ...drivers];
  };
  assert.deepEqual(flags(['README.md', 'docs/guides/setup.md']), ['docs']);
  assert.deepEqual(flags(['website/build.mjs']), ['website']);
  assert.deepEqual(flags(['plugins/agent-definitions/assistant/prompt.md']), ['core']);
  assert.deepEqual(flags(['packages/harness-driver-pi/README.md']), ['docs']);
  assert.deepEqual(flags(['packages/prompts/src/index.ts']), ['core', 'macos', 'windows']);
  assert.deepEqual(flags(['scripts/build/runtime-assets.mjs']), ['core', 'windows']);
  assert.deepEqual(flags(['evals/core/process.mjs']), ['core', 'windows']);
  assert.deepEqual(flags(['evals/tests/fixtures/slow-worker.mjs']), ['core', 'windows']);
  assert.deepEqual(flags(['apps/desktop/dev/windows.mjs']), ['core', 'windows']);
  assert.deepEqual(flags(['apps/desktop/native/Client.swift']), ['core', 'macos']);
  assert.deepEqual(flags(['apps/desktop/native-windows/Client.cs']), ['core', 'windows']);
  assert.deepEqual(flags(['apps/desktop/src/renderer/main.ts']), ['core', 'macos', 'windows']);
  for (const dependency of [
    'apps/hub/src/server.js',
    'packages/secure-transport/src/client.ts',
    'tests/support/transport-fixture.mjs',
  ])
    assert.ok(flags([dependency]).includes('mobile'));
  assert.deepEqual(flags(['apps/mobile/src/App.tsx']), ['core', 'mobile']);
  assert.ok(flags(['apps/desktop/branding/hi-harness-logo-source.png']).includes('mobile'));
  assert.deepEqual(flags(['apps/mobile/modules/hh-direct-tls/ios/Tls.swift']), ['core', 'mobile']);
  assert.deepEqual(flags(['packages/client-sdk/src/device.ts']), [
    'core',
    'mobile',
    'macos',
    'windows',
  ]);
  assert.deepEqual(flags(['packages/contracts/src/identity.ts']), [
    'core',
    'mobile',
    'macos',
    'windows',
    'codex',
    'pi',
    'openclaw',
    'opencode',
    'dsh',
  ]);
  assert.deepEqual(flags(['packages/design-tokens/src/mobile.ts']), [
    'core',
    'mobile',
    'macos',
    'windows',
  ]);
  assert.deepEqual(flags(['packages/harness-driver-pi/src/index.ts', 'website/index.html']), [
    'core',
    'website',
    'pi',
  ]);
  assert.deepEqual(flags(['packages/harness-driver-dsh/src/index.ts']), ['core', 'dsh']);
  assert.deepEqual(flags(['packages/harness-adapter/tests/driver-fixture.mjs']), [
    'core',
    'codex',
    'pi',
    'openclaw',
    'opencode',
    'dsh',
  ]);
  assert.deepEqual(flags(['pnpm-lock.yaml']), [
    'core',
    'mobile',
    'macos',
    'windows',
    'docs',
    'website',
    'codex',
    'pi',
    'openclaw',
    'opencode',
    'dsh',
  ]);
});
