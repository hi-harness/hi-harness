// Run each measurement in a fresh process: node --expose-gc tests/realtime-stress.mjs [1|5|20]
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import { createRealtimeListener } from '../dist/realtime.js';
import { serve, headers, until } from './realtime-fixture.mjs';

const active = new Map();
const hook = createHook({
  init(id, type) {
    if (['WORKER', 'Timeout', 'TCPWRAP', 'MESSAGEPORT'].includes(type)) active.set(id, type);
  },
  destroy(id) {
    active.delete(id);
  },
}).enable();
const fixture = await serve();
// Avoid measuring Node's one-second HTTP Date header cache.
fixture.handle = ({ response }) => {
  response.sendDate = false;
};
let generation = 0;
const failures = [];
function open() {
  return createRealtimeListener(
    {
      generation: ++generation,
      apiBaseUrl: fixture.apiBaseUrl,
      wsOrigin: fixture.wsOrigin,
      expectedProjectId: 'p',
      headers,
    },
    {
      onFailure: ({ reason }) => failures.push(reason),
      onTrigger: assert.fail,
      onChunkRejected: assert.fail,
      onCancelStuck: assert.fail,
    },
  );
}
const rss = () => Math.round((process.memoryUsage.rss() / 1048576) * 10) / 10;
const count = Number(process.argv[2]);
try {
  global.gc?.();
  const base = rss();
  if (count) {
    const start = performance.now();
    const listeners = Array.from({ length: count }, open);
    await Promise.all(listeners.map((l) => l.ready));
    const startupMs = Math.round(performance.now() - start);
    assert.equal(fixture.peers.length, count);
    const total = rss();
    console.log({
      workers: count,
      baselineMiB: base,
      rssMiB: total,
      deltaMiB: +(total - base).toFixed(1),
      startupMs,
    });
    await Promise.all(listeners.map((l) => l.close('stop')));
    assert.deepEqual(failures, []);
  } else {
    const samples = [];
    let current = open();
    await current.ready;
    for (let cycle = 1; cycle <= 100; cycle++) {
      fixture.current.socket.destroy();
      assert.equal((await current.closed).failure.reason, 'socket_closed');
      await until(() => fixture.sockets.size === 0, 'all sockets closed');
      fixture.peers.length = 0;
      fixture.requests.length = 0;
      await setImmediate();
      assert.equal([...active.values()].filter((type) => type === 'WORKER').length, 0);
      current = open();
      await current.ready;
      if (cycle % 10 === 0) {
        global.gc?.();
        samples.push(rss());
      }
    }
    await current.close('stop');
    assert.equal(failures.length, 100);
    assert.ok(
      Math.max(...samples.slice(1)) - samples[0] < 128,
      'RSS growth exceeds 128 MiB after warmup',
    );
    console.log({ cycles: 100, baselineMiB: base, rssEveryTenCyclesMiB: samples });
  }
} finally {
  await fixture.close();
}
for (let spin = 0; spin < 100 && active.size; spin++) await setImmediate();
assert.deepEqual([...active.values()], []);
assert.equal(fixture.sockets.size, 0);
hook.disable();
console.log({ sockets: fixture.sockets.size, workers: 0, timers: 0, ports: 0 });
