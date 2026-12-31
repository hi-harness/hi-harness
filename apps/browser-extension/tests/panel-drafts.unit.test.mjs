import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { build } from 'esbuild';
import { parseHTML } from 'linkedom';

const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8');
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/panel.js', import.meta.url))],
  bundle: true,
  write: false,
});
const panel = new Script(bundle.outputFiles[0].text);
const dest = { kind: 'temporary', key: 'chat' };
const binding = { instance: 'fixture', scope: 'agent' };
const slot = 'draft:fixture/agent/temporary/chat';
const receipt = (id) => 'send:fixture/agent:' + id;
const accepted = { receipt: { accepted: true } };
const mainSlot = 'draft:fixture/agent/main';
const mainRoute = { dest: { kind: 'main' }, temporary: dest };

class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function profile() {
  const saved = {};
  const listeners = [];
  const sends = [];
  const watches = [];
  const locks = new Map();
  function request(key, run) {
    const next = (locks.get(key) ?? Promise.resolve()).then(run);
    locks.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }
  const session = {
    async get(keys) {
      return structuredClone(Object.fromEntries([keys].flat().map((key) => [key, saved[key]])));
    },
    async set(values) {
      for (const [key, value] of Object.entries(values)) {
        const oldValue = saved[key];
        saved[key] = structuredClone(value);
        for (const listener of listeners)
          listener({ [key]: { oldValue, newValue: value } }, 'session');
      }
    },
    async remove(key) {
      delete saved[key];
    },
  };
  const unused = { addListener() {} };
  const chrome = {
    storage: { session, onChanged: { addListener: (f) => listeners.push(f) } },
    tabs: { onActivated: unused, onUpdated: unused },
    windows: { getCurrent: async () => ({ id: listeners.length }), onFocusChanged: unused },
    i18n: { getUILanguage: () => 'en' },
    runtime: {
      async sendMessage({ op, data }) {
        if (op === 'send') {
          const send = Promise.withResolvers();
          sends.push(send);
          return send.promise;
        }
        if (op === 'prefs')
          return { ok: true, data: { binding, dest, temporary: dest, lang: 'en' } };
        if (op === 'choose') return { ok: true, data: { dest: data.dest, temporary: dest } };
        assert.equal(op, 'currentPage');
        return { ok: true, data: { title: 'Source', host: 'example.test', tabId: 7 } };
      },
      connect() {
        let receive;
        return {
          onDisconnect: unused,
          onMessage: { addListener: (fn) => (receive = fn) },
          postMessage({ generation, dest }) {
            watches.push(dest.kind);
            receive({ type: 'snapshot', generation, data: { messages: [] } });
          },
        };
      },
    },
  };
  async function open() {
    const { window, document } = parseHTML(html);
    // linkedom exposes a read-only value on select elements.
    for (const select of document.querySelectorAll('select'))
      Object.defineProperty(select, 'value', { writable: true });
    panel.runInNewContext({
      window,
      document,
      chrome,
      crypto,
      structuredClone,
      URL,
      navigator: { locks: { request } },
      HTMLElement: window.HTMLElement,
      customElements: window.customElements,
      ResizeObserver: Observer,
      IntersectionObserver: Observer,
      clearTimeout,
      clearInterval,
      setTimeout,
      __HI_MESSAGES__: { en: {} },
    });
    await tick();
    return (id) => document.getElementById(id);
  }
  function refreshBinding() {
    for (const listener of listeners)
      listener(
        { binding: { oldValue: binding, newValue: { ...binding, label: 'Updated' } } },
        'local',
      );
  }
  return {
    open,
    saved,
    session,
    sends,
    watches,
    refreshBinding,
    closePanels: () => listeners.splice(0),
  };
}

function type(panel, text) {
  const input = panel('text');
  input.value = text;
  input.oninput({ target: input });
}

async function sending(context = profile()) {
  const first = await context.open();
  type(first, 'question');
  const submitted = first('composer').onsubmit({ preventDefault() {} });
  await tick();
  const id = context.saved[slot].pending.data.payload.id;
  return { ...context, first, submitted, id, send: context.sends[0] };
}

test('a panel opened during delivery unlocks only for the matching receipt even if the sender closes', async () => {
  const { open, session, saved, id, closePanels } = await sending();
  closePanels();
  const second = await open();
  await session.set({
    [receipt('another')]: accepted,
    ['send:other/agent:' + id]: accepted,
    [receipt(id)]: { id, destination: dest },
  });
  assert.equal(second('text').value, 'question');
  assert.equal(second('text').disabled, true);
  assert.equal(second('modelPicker').disabled, true);
  assert.equal(second('discard').hidden, false);
  assert.equal(second('submit').title, 'retry');
  await session.set({ [receipt(id)]: accepted });
  await tick();
  assert.equal(second('text').value, '');
  assert.equal(second('text').disabled, false);
  assert.equal(second('modelPicker').disabled, false);
  assert.equal(second('discard').hidden, true);
  assert.equal(second('submit').title, 'send');
  assert.equal(saved[slot]?.pending, undefined);
});

test('reopening after delivery reconciles a receipt saved while no panel was listening', async () => {
  const { open, session, id, closePanels } = await sending();
  closePanels();
  await session.set({ [receipt(id)]: accepted });
  const reopened = await open();
  assert.equal(reopened('text').value, '');
  assert.equal(reopened('text').disabled, false);
});

test('a late success cannot overwrite the replacement draft from another panel', async () => {
  const { open, session, send, submitted, id } = await sending();
  const second = await open();
  second('discard').onclick();
  type(second, 'replacement');
  await tick();
  await session.set({ [receipt(id)]: accepted });
  send.resolve({ ok: true, data: { accepted: true } });
  await submitted;
  assert.equal(second('text').value, 'replacement');
  assert.equal((await open())('text').value, 'replacement');
});

test('an edit made while another panel clears an accepted request survives reopening', async () => {
  const context = profile();
  const sibling = await context.open();
  const { session, send, submitted, open, id } = await sending(context);
  await session.set({ [receipt(id)]: accepted });
  const resume = Promise.withResolvers();
  const get = session.get;
  session.get = async (keys) => {
    const result = await get(keys);
    if (keys === slot) await resume.promise;
    return result;
  };
  send.resolve({ ok: true, data: { accepted: true } });
  await tick();
  type(sibling, 'next message');
  await tick();
  resume.resolve();
  await submitted;
  await tick();
  assert.equal((await open())('text').value, 'next message');
});

test('losing the response after acceptance does not restore the old request over a new draft', async () => {
  const { first, open, session, send, submitted, id } = await sending();
  const second = await open();
  await session.set({ [receipt(id)]: accepted });
  assert.equal(second('text').disabled, false);
  type(second, 'replacement');
  await tick();
  send.reject(Error('Message port closed'));
  await submitted;
  assert.equal((await open())('text').value, 'replacement');
  assert.equal(first('text').disabled, false);
  assert.equal(first('discard').hidden, true);
  assert.equal(first('status').textContent, '');
});

test('a failed parallel retry respects the original acceptance and the next draft', async () => {
  const { first, open, session, send, sends, submitted, id } = await sending();
  const second = await open();
  const retry = second('composer').onsubmit({ preventDefault() {} });
  await tick();
  assert.equal(sends.length, 2);
  await session.set({ [receipt(id)]: accepted });
  send.resolve({ ok: true, data: { accepted: true } });
  await submitted;
  type(first, 'next question');
  await tick();
  sends[1].resolve({ ok: false, code: 'offline' });
  await retry;
  assert.equal((await open())('text').value, 'next question');
  assert.equal(second('text').disabled, false);
  assert.equal(second('discard').hidden, true);
  assert.equal(second('status').textContent, '');
});

test('the active sender cannot discard a pending request before delivery completes', async () => {
  const { first, open, session, send, submitted, id } = await sending();
  const cancel = first('discard');
  const blocked = cancel.hidden || cancel.disabled;
  cancel.onclick();
  await tick();
  await session.set({ [receipt(id)]: accepted });
  send.resolve({ ok: true, data: { accepted: true } });
  await submitted;
  assert.equal((await open())('text').value, '');
  assert.ok(blocked);
});

test('an unconfirmed send remains retryable under its original request ID', async () => {
  const { first, open, send, submitted, saved, id } = await sending();
  send.resolve({ ok: false, code: 'offline' });
  await submitted;
  assert.equal(first('submit').title, 'retry');
  assert.equal(saved[slot].pending.data.payload.id, id);
  const second = await open();
  assert.equal(second('submit').title, 'retry');
  assert.equal(second('discard').hidden, false);
});

test('a failed send cannot overwrite an edit after cancellation in a restored panel', async () => {
  const { open, send, submitted } = await sending();
  const second = await open();
  second('discard').onclick();
  type(second, 'replacement');
  await tick();
  send.resolve({ ok: false, code: 'offline' });
  await submitted;
  assert.equal((await open())('text').value, 'replacement');
});

test('a failed receipt lookup leaves the saved request available for retry', async () => {
  const { first, session, send, submitted, id, saved } = await sending();
  const get = session.get;
  session.get = async (key) => {
    if (key === receipt(id)) throw Error('Storage unavailable');
    return get(key);
  };
  send.resolve({ ok: false, code: 'offline' });
  await submitted;
  assert.equal(first('submit').title, 'retry');
  assert.equal(first('submit').disabled, false);
  assert.equal(saved[slot].pending.data.payload.id, id);
});

for (const action of ['cancel', 'accept']) {
  test(`a sender cannot remove the page over a replacement draft after ${action}`, async () => {
    const { first, open, session, send, submitted, id } = await sending();
    const second = await open();
    assert.equal(first('currentPage').hidden, false);
    if (action === 'accept') await session.set({ [receipt(id)]: accepted });
    else second('discard').onclick();
    type(second, 'replacement');
    await tick();
    const disabled = first('omitPage').disabled;
    first('omitPage').onclick();
    await tick();
    if (action === 'cancel') await session.set({ [receipt(id)]: accepted });
    send.resolve({ ok: true, data: { accepted: true } });
    await submitted;
    assert.equal((await open())('text').value, 'replacement');
    assert.equal(disabled, true);
    assert.equal(first('omitPage').disabled, false);
    second('omitPage').click();
    assert.equal(second('currentPage').hidden, true);
  });
}

test('a receipt read error during startup keeps the watch and retry available', async () => {
  const { open, session, id, watches, closePanels } = await sending();
  closePanels();
  const get = session.get;
  session.get = async (key) => {
    if (key === receipt(id)) {
      session.get = get;
      throw Error('Storage unavailable');
    }
    return get(key);
  };
  const restored = await open();
  assert.deepEqual(watches, ['temporary', 'temporary']);
  assert.equal(restored('text').value, 'question');
  assert.equal(restored('submit').title, 'retry');
  assert.equal(restored('submit').disabled, false);
  await session.set({ [receipt(id)]: accepted });
  assert.equal(restored('text').disabled, false);
});

for (const route of ['click', 'broadcast']) {
  test(`a failed cleanup does not block a later conversation switch by ${route}`, async () => {
    const { first, session, send, submitted, id } = await sending();
    await session.set({ [receipt(id)]: accepted, [mainSlot]: { text: 'saved main' } });
    const get = session.get;
    session.get = async (key) => {
      if (key === slot) {
        session.get = get;
        throw Error('Storage unavailable');
      }
      return get(key);
    };
    send.resolve({ ok: true, data: { accepted: true } });
    await submitted;
    assert.notEqual(first('status').textContent, '');
    if (route === 'click') first('mainChat').click();
    else await session.set({ 'browser-target:fixture/agent': mainRoute });
    await tick();
    assert.equal(first('text').value, 'saved main');
  });
}

for (const action of ['discard', 'retry']) {
  test(`a stale panel cannot overwrite another panel's edit on ${action}`, async () => {
    const { first, open, send, submitted, session, id, sends } = await sending();
    const second = await open();
    const stale = await open();
    second('discard').onclick();
    type(second, 'replacement');
    await tick();
    const retry =
      action === 'retry'
        ? stale('composer').onsubmit({ preventDefault() {} })
        : stale('discard').onclick();
    await tick();
    await session.set({ [receipt(id)]: accepted });
    send.resolve({ ok: true, data: { accepted: true } });
    await submitted;
    sends[1]?.resolve({ ok: true, data: { accepted: true } });
    await retry;
    assert.equal(first('text').disabled, false);
    assert.equal((await open())('text').value, 'replacement');
  });
}

test('a failed pre-dispatch save leaves the editor usable without sending', async () => {
  const { open, session, sends } = profile();
  const first = await open();
  type(first, 'question');
  await tick();
  const set = session.set;
  session.set = async () => {
    session.set = set;
    throw Error('Storage unavailable');
  };
  await first('composer').onsubmit({ preventDefault() {} });
  assert.equal(sends.length, 0);
  assert.equal(first('text').disabled, false);
  assert.equal(first('text').value, 'question');
  assert.notEqual(first('status').textContent, '');
  type(first, 'edited');
  await tick();
  assert.equal((await open())('text').value, 'edited');
});

test('refreshing the binding does not write the local pending copy over another edit', async () => {
  const { first, refreshBinding, session, send, submitted, id } = await sending();
  await session.set({ [slot]: { text: 'replacement' } });
  refreshBinding();
  await tick();
  await session.set({ [receipt(id)]: accepted });
  send.resolve({ ok: true, data: { accepted: true } });
  await submitted;
  assert.equal(first('text').value, 'replacement');
});
