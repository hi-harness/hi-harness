import test from 'node:test';
import assert from 'node:assert/strict';
import { access, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCodexDeviceAuthManager,
  parseCodexDeviceAuthOutput,
  stripAnsi,
} from '../dist/install/codex-device-auth.js';

async function writeFakeCodex(dir, script) {
  const file = join(dir, 'fake-codex.cjs');
  await writeFile(file, '#!/usr/bin/env node\n' + script, 'utf8');
  await chmod(file, 0o755);
  return file;
}

test('parseCodexDeviceAuthOutput strips ANSI and extracts OpenAI URL + device code', () => {
  const raw =
    '\u001b[1mWelcome to Codex\u001b[0m\n' +
    '1. Open this link in your browser:\n' +
    '   \u001b[34mhttps://auth.openai.com/codex/device\u001b[0m\n' +
    '2. Enter this one-time code:\n' +
    '   \u001b[32mAB12-9XZ45\u001b[0m\n';
  assert.ok(stripAnsi(raw).includes('https://auth.openai.com/codex/device'));
  assert.deepEqual(parseCodexDeviceAuthOutput(raw), {
    verificationUrl: 'https://auth.openai.com/codex/device',
    userCode: 'AB12-9XZ45',
  });
});

test('parseCodexDeviceAuthOutput rejects non-OpenAI URLs while preserving code', () => {
  const raw = 'Visit https://evil.example.com/codex/device and enter Q7K9-M2P4';
  assert.deepEqual(parseCodexDeviceAuthOutput(raw), {
    userCode: 'Q7K9-M2P4',
  });
});

test('createCodexDeviceAuthManager reuses in-flight auth, cancels cleanly, completes, and logs out', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-codex-device-auth-'));
  try {
    const marker = join(dir, 'logged-in');
    const command = await writeFakeCodex(
      dir,
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === '--device-auth') {
  console.log('Open https://auth.openai.com/codex/device');
  console.log('Enter code: K7M2-9PQ4X');
  if (process.env.FAKE_COMPLETE === '1') {
    setTimeout(() => {
      fs.writeFileSync(${JSON.stringify(marker)}, '1');
      process.exit(0);
    }, 60);
  } else {
    setInterval(() => {}, 1000);
  }
} else if (args[0] === 'logout') {
  try { fs.unlinkSync(${JSON.stringify(marker)}); } catch {}
  process.exit(0);
} else {
  process.exit(0);
}
`,
    );

    let invalidated = 0;
    const manager = createCodexDeviceAuthManager({
      discover: async () => ({ command, args: [], version: '0.180.0' }),
      codexHome: () => dir,
      invalidate: async () => {
        invalidated += 1;
      },
      checkLoginStatus: async () => {
        try {
          await access(marker);
          return 'chatgpt';
        } catch {
          return 'signedOut';
        }
      },
    });

    const first = await manager.start();
    assert.equal(first.status, 'pending');
    assert.equal(first.verificationUrl, 'https://auth.openai.com/codex/device');
    assert.equal(first.userCode, 'K7M2-9PQ4X');

    const second = await manager.start();
    assert.equal(second.startedAt, first.startedAt);
    assert.equal(second.status, 'pending');

    const cancelled = await manager.cancel();
    assert.equal(cancelled.status, 'cancelled');

    process.env.FAKE_COMPLETE = '1';
    try {
      const started = await manager.start();
      assert.equal(started.verificationUrl, 'https://auth.openai.com/codex/device');
      assert.equal(started.userCode, 'K7M2-9PQ4X');
      await new Promise((resolve) => setTimeout(resolve, 180));
      const done = await manager.status();
      assert.equal(done.status, 'completed');
      assert.equal(done.loginStatus, 'chatgpt');
      assert.equal(invalidated, 1);

      const out = await manager.logout();
      assert.deepEqual(out, { ok: true, loginStatus: 'signedOut' });
      assert.equal(invalidated, 2);
    } finally {
      delete process.env.FAKE_COMPLETE;
      await manager.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createCodexDeviceAuthManager deduplicates concurrent start() and expires timed-out auth', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-codex-device-auth-conc-'));
  try {
    let discoverCount = 0;
    const command = await writeFakeCodex(
      dir,
      `
console.log('https://auth.openai.com/codex/device');
console.log('Z9X8-7W6V');
setInterval(() => {}, 1000);
`,
    );
    const manager = createCodexDeviceAuthManager({
      discover: async () => {
        discoverCount += 1;
        await new Promise((r) => setTimeout(r, 30));
        return { command, args: [], version: '0.180.0' };
      },
      codexHome: () => dir,
      authTtlMs: 500,
      checkLoginStatus: async () => 'signedOut',
    });
    try {
      const [a, b] = await Promise.all([manager.start(), manager.start()]);
      assert.equal(discoverCount, 1);
      assert.equal(a.status, 'pending');
      assert.equal(b.startedAt, a.startedAt);
      await new Promise((r) => setTimeout(r, 700));
      const expired = await manager.status();
      assert.equal(expired.status, 'failed');
      assert.equal(expired.error, 'codex_device_auth_expired');
    } finally {
      await manager.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('logout never reports success while the CLI is still signed in', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-logout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = await writeFakeCodex(dir, 'process.exit(1)');
  const manager = createCodexDeviceAuthManager({
    discover: async () => ({ command, args: [], version: '0.180.0' }),
    codexHome: () => dir,
    checkLoginStatus: async () => 'chatgpt',
  });
  t.after(() => manager.dispose());
  await assert.rejects(manager.logout(), /codex_logout_failed/);
});
