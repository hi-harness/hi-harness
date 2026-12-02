import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('./index.html', import.meta.url), 'utf8').match(
  /<script>([\s\S]*)<\/script>/,
)[1];
class Element {
  constructor() {
    this.value = '';
    this.children = [];
    this.hidden = false;
    this.textContent = '';
    this.dataset = {};
  }
  replaceChildren(...nodes) {
    this.children = nodes;
    this.value = nodes[0]?.value ?? '';
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  get options() {
    return this.children;
  }
  querySelector() {
    return (this.child ??= new Element());
  }
  closest() {
    return this;
  }
  setAttribute() {}
  addEventListener() {}
}
function fixture() {
  const elements = new Map(),
    requests = [],
    timers = new Map();
  let nextTimer = 0;
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const context = vm.createContext({
    document: {
      getElementById: element,
      createElement: () => new Element(),
      createTextNode: (text) => ({ textContent: text }),
      querySelectorAll: () => [],
      hidden: false,
    },
    location: { search: '?mode=standalone' },
    history: { replaceState() {} },
    URLSearchParams,
    URL,
    console,
    setTimeout: (fn) => {
      timers.set(++nextTimer, fn);
      return nextTimer;
    },
    clearTimeout: (id) => timers.delete(id),
    fetch: (url) =>
      new Promise((resolve, reject) =>
        requests.push({ url, resolve: (d) => resolve({ ok: true, json: async () => d }), reject }),
      ),
  });
  vm.runInContext(script, context);
  return { context, element, requests, timers };
}
function response(
  id,
  items = [
    {
      conversationId: id + '-chat',
      title: id,
      nativeSessions: [{ nativeSessionId: id + '-native', kind: 'codex' }],
    },
  ],
) {
  return {
    available: true,
    source: 'workspace-association',
    scope: id,
    accounts: [{ id, accountId: id }],
    agents: { items: [{ agentId: id }] },
    agentId: id,
    conversations: { items },
    warnings: [],
  };
}
test('a late empty selection cannot overwrite a newer populated service', async () => {
  const f = fixture();
  f.element('instances').value = 'old';
  const old = f.context.selectInstance();
  f.element('instances').value = 'new';
  const current = f.context.selectInstance();
  f.requests[1].resolve(response('new'));
  await current;
  f.requests[0].resolve(response('old', []));
  await old;
  assert.equal(f.element('conversations').value, 'new-chat');
  assert.equal(f.element('agents').value, 'new');
  assert.equal(f.element('openConversation').disabled, false);
  assert.equal(f.timers.size, 0);
});
test('deep links still reject a conversation absent from the discovered selection', async () => {
  const f = fixture();
  const opening = f.context.openLinkedConversation(
    new URLSearchParams({ instance: 'service', conversation: 'foreign' }),
  );
  f.requests[0].resolve({ items: [{ id: 'service', processName: 'node', pid: 1, port: 123 }] });
  await new Promise((resolve) => setImmediate(resolve));
  f.requests[1].resolve(response('service'));
  await assert.rejects(opening, /不属于所选服务/);
  assert.equal(f.requests.length, 2, 'does not attempt to fetch foreign conversation body');
});

test('a completed tool becomes separate call and result without inventing missing output', () => {
  const f = fixture();
  const items = f.context.flatEvents([
    {
      kind: 'tool',
      name: 'search',
      raw: { id: 'call-1', arguments: { q: 'hello' }, contentItems: [{ text: 'found' }] },
    },
    { kind: 'tool', name: 'pending', raw: { id: 'call-2', arguments: { q: 'wait' } } },
  ]);
  assert.deepEqual(
    Array.from(items, (x) => x.kind),
    ['tool_call', 'tool_result', 'tool_call'],
  );
  assert.equal(items[0].callId, items[1].callId);
  assert.equal(JSON.parse(items[0].text).q, 'hello');
  assert.match(items[1].text, /found/);
});
