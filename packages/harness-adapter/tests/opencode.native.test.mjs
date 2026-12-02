import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
const { Harness, OpenCodeDriver } = await import(
  process.env.HH_ADAPTER_MODULE ?? './driver-fixture.mjs'
);

test(
  'native OpenCode: isolated server creates and resumes a persistent session without deleting history',
  { skip: process.env.HH_NATIVE_OPENCODE !== '1', timeout: 60000 },
  async () => {
    const directory = await mkdtemp(tmpdir() + '/hh-opencode-session-');
    const child = spawn('opencode', ['serve', '--pure', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd: directory,
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        XDG_CONFIG_HOME: directory + '/config',
        XDG_DATA_HOME: directory + '/data',
        XDG_CACHE_HOME: directory + '/cache',
        XDG_STATE_HOME: directory + '/state',
        OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
        OPENCODE_CONFIG_CONTENT: '{}',
        OPENCODE_SERVER_PASSWORD: 'synthetic-isolated-test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let h;
    const stop = () => {
      try {
        if (process.platform === 'win32') child.kill('SIGTERM');
        else process.kill(-child.pid, 'SIGTERM');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    };
    try {
      const baseUrl = await new Promise((resolve, reject) => {
        let text = '';
        const timer = setTimeout(() => reject(Error('OpenCode startup timeout')), 30000);
        child.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once('exit', () => {
          clearTimeout(timer);
          reject(Error('OpenCode exited before ready'));
        });
        const read = (chunk) => {
          text = (text + chunk).slice(-4096);
          const match = text.match(/http:\/\/127\.0\.0\.1:\d+/);
          if (match) {
            clearTimeout(timer);
            resolve(match[0]);
          }
        };
        child.stdout.on('data', read);
        child.stderr.on('data', read);
      });
      const headers = {
        authorization:
          'Basic ' + Buffer.from('opencode:synthetic-isolated-test').toString('base64'),
      };
      assert.equal(
        (await fetch(baseUrl + '/global/health', { headers }).then((r) => r.json())).healthy,
        true,
      );
      const make = () => {
        const value = new Harness(new OpenCodeDriver({ baseUrl, directory, headers }));
        value.mount({ id: 'instructions', version: '1', systemPrompt: 'SYNTHETIC_SYSTEM' });
        return value;
      };
      h = make();
      const receipt = await h.createConversation();
      assert.match(receipt.nativeId, /^ses/);
      await h.closeSession(receipt.id);
      await h.dispose();
      h = make();
      const resumed = await h.resumeSession(receipt);
      assert.equal(resumed.nativeId, receipt.nativeId);
      await h.closeSession(receipt.id);
    } finally {
      await h?.dispose();
      stop();
      await new Promise((resolve) => setTimeout(resolve, 250));
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
      await rm(directory, { recursive: true, force: true });
    }
  },
);
