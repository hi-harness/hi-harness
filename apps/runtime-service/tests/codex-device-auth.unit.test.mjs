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
      // Return the pending snapshot without waiting for a subprocess to print a code.
      initialWaitMs: 0,
      authTtlMs: 500,
      checkLoginStatus: async () => 'signedOut',
    });
    try {
      const [a, b] = await Promise.all([manager.start(), manager.start()]);
      assert.equal(discoverCount, 1);
      assert.equal(a.status, 'pending');
      assert.equal(b.startedAt, a.startedAt);
      let expired = await manager.status();
      const deadline = Date.now() + 5000;
      while (expired.status === 'pending' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
        expired = await manager.status();
      }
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

test('device network failure reports a safe diagnostic and drops any transient code', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'device-net-'));
  const command = await writeFakeCodex(
    dir,
    "console.error('error sending request for url (https://auth.openai.com/api/accounts/deviceauth/usercode)'); process.exitCode=1;",
  );
  const manager = createCodexDeviceAuthManager({
    discover: async () => ({ command, args: [], version: '1' }),
  });
  t.after(async () => {
    await manager.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const state = await manager.start();
  assert.equal(state.status, 'failed');
  assert.equal(state.error, 'codex_device_auth_unreachable');
  assert.equal(state.userCode, undefined);
});

test('device auth distinguishes refused, rate-limited and missing device codes without echoing output', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'device-diagnostic-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [output, reason] of [
    ['403 Forbidden', 'denied'],
    ['429 Too Many Requests', 'rate_limited'],
    ['invalid response', 'unavailable'],
  ]) {
    const command = await writeFakeCodex(
      dir,
      `console.error(${JSON.stringify(output)}); process.exitCode=1;`,
    );
    const manager = createCodexDeviceAuthManager({
      discover: async () => ({ command, args: [], version: '1' }),
    });
    try {
      assert.equal((await manager.start()).error, 'codex_device_auth_' + reason);
    } finally {
      await manager.dispose();
    }
  }
});

test('device login requires verified status even after a successful process exit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'device-verify-'));
  const command = await writeFakeCodex(dir, 'process.exit(0)');
  const manager = createCodexDeviceAuthManager({
    discover: async () => ({ command, args: [], version: '1' }),
    codexHome: () => dir,
    checkLoginStatus: async () => 'signedOut',
  });
  t.after(async () => {
    await manager.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal((await manager.start()).status, 'failed');
});

test(
  'device cancellation releases inherited pipes after the launcher exits',
  { skip: process.platform === 'win32', timeout: 5000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'device-group-'));
    const command = await writeFakeCodex(
      dir,
      `
 require('node:child_process').spawn(process.execPath,['-e',"console.log('https://auth.openai.com/codex/device A1BC-2345'); setTimeout(()=>{},10000)"],{stdio:'inherit'}).unref()
 `,
    );
    const manager = createCodexDeviceAuthManager({
      discover: async () => ({ command, args: [], version: '1' }),
      codexHome: () => dir,
    });
    t.after(async () => {
      await manager.dispose();
      await rm(dir, { recursive: true, force: true });
    });
    assert.equal((await manager.start()).userCode, 'A1BC-2345');
    assert.equal((await manager.cancel()).status, 'cancelled');
  },
);
