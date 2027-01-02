import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

export const channel = 'private-p_triggers';
export const ack = 'pusher_internal:subscription_succeeded';
export const headers = { 'x-user-api-key': 'fixture', 'x-org-id': 'o', 'x-project-id': 'p' };
export const account = {
  id: 'ca',
  toolkit: { slug: 'example' },
  status: 'ACTIVE',
  word_id: 'example account',
};
export function item(id = 'one') {
  return { id, trigger_name: 'EXAMPLE_UPDATE', connected_account_id: 'ca', disabled_at: null };
}
export function trigger(id = 'one', user = 'hh-test', linked = 'ca') {
  return {
    appName: 'example',
    payload: { title: 'Event' },
    metadata: {
      nanoId: id,
      triggerName: 'EXAMPLE_UPDATE',
      connection: { clientUniqueUserId: user, connectedAccountNanoId: linked },
    },
  };
}
export async function until(predicate, description = 'condition', timeout = 5000) {
  const end = performance.now() + timeout;
  while (!(await predicate())) {
    if (performance.now() >= end) assert.fail('Timed out waiting for ' + description);
    await delay(10);
  }
}
export function json(response, value, status = 200, extra = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...extra });
  response.end(JSON.stringify(value));
}

function peer(socket, fixture) {
  let buffer = Buffer.alloc(0);
  const send = (event, data = {}, channelName) => {
    const payload = Buffer.from(JSON.stringify({ event, data, channel: channelName }));
    const size = payload.length;
    const prefix = size < 126 ? [129, size] : [129, 126, size >> 8, size & 255];
    socket.write(Buffer.concat([Buffer.from(prefix), payload]));
  };
  const client = { socket, send, frames: [], closed: false };
  socket.on('end', () => socket.end());
  socket.on('close', () => {
    client.closed = true;
  });
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 6) {
      const opcode = buffer[0] & 15;
      assert.ok(buffer[1] & 128);
      let length = buffer[1] & 127;
      let offset = 2;
      if (length === 126) {
        length = buffer.readUInt16BE(2);
        offset += 2;
      }
      assert.notEqual(length === 127 && offset === 2, true);
      if (buffer.length < offset + 4 + length) return;
      const payload = buffer.subarray(offset + 4, offset + 4 + length);
      for (let i = 0; i < length; i++) payload[i] ^= buffer[offset + (i % 4)];
      buffer = buffer.subarray(offset + 4 + length);
      if (opcode === 8) {
        fixture.closes++;
        if (!fixture.ignoreClose) socket.end(Buffer.from([136, 0]));
        continue;
      }
      assert.equal(opcode, 1);
      const frame = JSON.parse(payload.toString());
      client.frames.push(frame);
      if (frame.event === 'pusher:subscribe') {
        assert.deepEqual(frame.data, { channel, auth: 'signed', channel_data: '{}' });
        if (fixture.ack) send(ack, {}, channel);
      }
      if (frame.event === 'pusher:ping' && fixture.pong) send('pusher:pong');
    }
  });
  return client;
}

export async function serve() {
  const sockets = new Set();
  const fixture = {
    sockets,
    peers: [],
    ack: true,
    pong: true,
    closes: 0,
    items: [item()],
    requests: [],
    get current() {
      return this.peers.at(-1);
    },
    count(path) {
      return this.requests.filter((r) => r.path === path).length;
    },
  };
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname.split('/').at(-1);
    const entry = { path, request, response, socket: request.socket };
    fixture.requests.push(entry);
    if (path === 'auth' || path === 'credentials') {
      assert.equal(request.headers['x-project-id'], 'p');
      assert.equal(request.headers['x-org-id'], 'o');
      assert.equal(request.headers['x-user-api-key'], fixture.key ?? 'fixture');
      assert.equal(request.method, path === 'auth' ? 'POST' : 'GET');
      if (path === 'auth') {
        assert.equal(request.headers['content-type'], 'application/x-www-form-urlencoded');
        let body = '';
        for await (const part of request) body += part;
        assert.equal(body, 'socket_id=10.20&channel_name=' + channel);
      }
    }
    if (fixture.handle?.(entry)) return;
    if (path === 'ca') return json(response, account);
    if (path === 'active') return json(response, { items: fixture.items });
    if (path === 'credentials')
      return json(response, { pusher_cluster: 'us2', pusher_key: 'key', project_id: 'p' });
    if (path === 'auth') return json(response, { auth: 'signed', channel_data: '{}' });
    if (request.method === 'DELETE') {
      fixture.items = fixture.items.filter((entry) => entry.id !== path);
      return json(response, { trigger_id: path });
    }
    json(response, {}, 404);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (request, socket) => {
    for (const name of Object.keys(headers)) assert.equal(request.headers[name], undefined);
    assert.equal(
      request.url,
      '/app/key?protocol=7&client=hi-harness-composio&version=0.1.0&flash=false',
    );
    const client = peer(socket, fixture);
    fixture.peers.push(client);
    if (fixture.stallUpgrade) return;
    const accept = createHash('sha1')
      .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
        accept +
        '\r\n\r\n',
    );
    client.send(
      'pusher:connection_established',
      JSON.stringify({ socket_id: '10.20', activity_timeout: 120 }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = '127.0.0.1:' + server.address().port;
  return Object.assign(fixture, {
    apiBaseUrl: 'http://' + address,
    wsOrigin: 'ws://' + address,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  });
}

// Virtualize only application timers. Undici, real TCP sockets and Workers share
// the test process and must keep their own clocks and cancellation handles.
export function scheduler() {
  const scheduled = new Set();
  let mono = 0;
  function add(callback, ms, interval) {
    const timer = {
      due: mono + ms,
      callback,
      interval,
      unref() {
        return this;
      },
    };
    scheduled.add(timer);
    return timer;
  }
  return {
    timers: {
      setTimeout: (fn, ms) => add(fn, ms, 0),
      setInterval: (fn, ms) => add(fn, ms, ms),
      clearTimeout: (timer) => scheduled.delete(timer),
      clearInterval: (timer) => scheduled.delete(timer),
    },
    nowMono: () => mono,
    pending: () => [...scheduled].filter((entry) => !entry.interval).length,
    tick(ms) {
      const end = mono + ms;
      while (scheduled.size) {
        const [timer] = [...scheduled].sort((a, b) => a.due - b.due);
        if (timer.due > end) break;
        mono = timer.due;
        if (timer.interval) timer.due += timer.interval;
        else scheduled.delete(timer);
        timer.callback();
      }
      mono = end;
    },
  };
}
