import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startWebHost } from './web-host.mjs';

const current = fileURLToPath(new URL('../dist/site/', import.meta.url));
const chrome =
  process.env.CHROME_BIN ??
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : 'google-chrome');
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
};

// Runs in a same-origin parent. Only the first navigation has an invitation.
async function exercise(invite, route, width) {
  const frame = document.querySelector('iframe');
  frame.width = width;
  const doc = () => frame.contentDocument;
  async function waitFor(label, find) {
    for (let i = 0; i < 300; i++) {
      const value = find();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw Error('Timed out waiting for ' + label);
  }
  const chat = () => doc()?.body?.innerText.includes('Browser history');
  try {
    frame.src = './web/' + invite;
    await waitFor('paired chat', chat);
    await waitFor('initial ' + route, () => doc().body.innerText.includes(route));
    const checkpoint = await fetch('./paired', { method: 'POST' });
    if (!checkpoint.ok) throw Error('Device checkpoint failed');
    const loaded = new Promise((resolve) =>
      frame.addEventListener('load', resolve, { once: true }),
    );
    frame.src = './web/';
    await loaded;
    (await waitFor('saved host', () => doc().querySelector('.saved button'))).click();
    await waitFor('reconnected chat', chat);
    await waitFor('reconnected ' + route, () =>
      doc().querySelector('main')?.innerText.includes(route),
    );
    const menu = doc().querySelector('button[aria-controls="navigation"]');
    if (menu?.offsetWidth) menu.click();
    (
      await waitFor('Work', () =>
        Array.from(doc().querySelectorAll('nav button')).find((b) => b.innerText.trim() === '工作'),
      )
    ).click();
    await waitFor('saved goal', () =>
      doc().querySelector('main')?.innerText.includes('Visible after reconnect'),
    );
    await fetch('./done', { method: 'POST' });
  } catch (error) {
    await fetch('./failure', { method: 'POST', body: error.message });
  }
}

async function verify(t, transport, previous) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser;
  t.after(async () => {
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) {
      const closed = once(browser, 'close');
      browser.kill();
      await closed;
    }
    server.closeAllConnections();
    server.close();
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { dir, register, api } = await startWebHost(t, origin);
  const { token } = await register('browser');
  const { conversationId } = await api(token, 'chat/conversations/main', {
    profileId: 'claude-code',
  });
  await api(token, 'chat/conversations/' + conversationId + '/messages', {
    text: 'Browser history',
    clientMessageId: randomUUID(),
  });
  await api(token, 'goals', { title: 'Browser goal', description: 'Visible after reconnect' });
  const devices = async () => (await api(token, 'devices')).items.map((d) => d.deviceId);
  assert.deepEqual(await devices(), []);
  const { pairingUri } = await api(token, 'devices/pairing', { transport });
  const invite = pairingUri.replace('hhpair://v1', '#/pair');
  const direct = transport === 'direct-e2ee';
  const prefix = '/' + randomUUID() + '/';
  const result = Promise.withResolvers();
  let site = previous ?? current;
  let paired;
  server.on('request', async (req, res) => {
    try {
      res.setHeader('cache-control', 'no-store');
      if (!req.url.startsWith(prefix)) return res.writeHead(404).end();
      const path = req.url.slice(prefix.length);
      if (path === '') {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        const args = JSON.stringify([
          invite,
          direct ? 'Direct E2EE' : 'Hub E2EE',
          direct ? 1200 : 390,
        ]);
        res.end(
          `<!doctype html><iframe height="780"></iframe><script>(${exercise})(...${args})</script>`,
        );
      } else if (path === 'paired' && req.method === 'POST') {
        paired = await devices();
        assert.equal(paired.length, 1);
        assert.ok(paired[0]);
        site = current;
        res.end();
      } else if (path === 'done' && req.method === 'POST') {
        assert.ok(paired);
        assert.deepEqual(await devices(), paired);
        res.end();
        result.resolve();
      } else if (path === 'failure') {
        let message = '';
        for await (const chunk of req) message += chunk;
        throw Error(message);
      } else if (path === 'web/' || /^web\/assets\/[\w-]+\.(js|css|png)$/.test(path)) {
        const file = path.slice(4) || 'index.html';
        res.setHeader('content-type', types[extname(file)]);
        res.end(await readFile(join(site, file)));
      } else res.writeHead(404).end();
    } catch (e) {
      res.writeHead(500).end();
      result.reject(e);
    }
  });
  // Trust just this disposable Runtime's self-signed public key.
  const cert = new X509Certificate(
    await readFile(join(dir, 'auth', 'direct-access', 'tls-cert.pem')),
  );
  const pin = createHash('sha256')
    .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
  browser = spawn(
    chrome,
    [
      '--headless',
      '--disable-gpu',
      '--no-first-run',
      '--disable-background-networking',
      '--user-data-dir=' + join(dir, 'chrome'),
      '--ignore-certificate-errors-spki-list=' + pin,
      origin + prefix,
    ],
    { stdio: 'ignore' },
  );
  browser.on('error', (e) => {
    if (e.code !== 'ENOENT' || previous) return result.reject(e);
    t.skip('Chrome is unavailable');
    result.resolve();
  });
  browser.on('exit', (code) => result.reject(Error('Chrome exited ' + code)));
  await result.promise;
}

for (const transport of ['direct-e2ee', 'hub']) {
  test('Web pairs and reconnects over ' + transport, { timeout: 60000 }, (t) =>
    verify(t, transport),
  );
  if (process.env.HH_WEB_PREVIOUS_SITE) {
    test(
      'Web reuses the existing ' + transport + ' device after a static bundle upgrade',
      { timeout: 60000 },
      (t) => verify(t, transport, resolve(process.env.HH_WEB_PREVIOUS_SITE)),
    );
  }
}
