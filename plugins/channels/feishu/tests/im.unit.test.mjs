import assert from 'node:assert/strict';
import test from 'node:test';
import { ChannelError } from '@hi-harness/contracts';
import { collectIm } from '../dist/im.js';

const input = {
  connectedAt: 100_000,
  identity: { tenantKey: 'tenant', appId: 'app', openId: 'ou_me', name: 'Me' },
};
const group = { chat_id: 'large', chat_mode: 'group' };
const direct = { chat_id: 'later', chat_mode: 'p2p' };
function message(id, at, thread_id) {
  return {
    message_id: id,
    create_time: String(at),
    msg_type: 'text',
    body: { content: JSON.stringify({ text: id }) },
    thread_id,
  };
}
function page(items, token) {
  return { data: { items, has_more: !!token, page_token: token } };
}

function collector(t, chats, history, checkpoint = null) {
  const delivered = [];
  let now;
  t.mock.method(Date, 'now', () => now);
  async function poll(at) {
    now = at;
    // Each invocation has only the serialized checkpoint from the previous worker.
    await collectIm(input, {
      signal: new AbortController().signal,
      progress() {},
      async request(operation, args) {
        if (operation === 'checkpoint') return structuredClone(checkpoint);
        if (operation === 'priority')
          return {
            attention: chats.map((chat) => ({ type: 'chat', id: chat.chat_id })),
            muted: [],
          };
        assert.equal(operation, 'cli');
        if (args[1] === '+chat-list') return { data: { chats, has_more: false } };
        assert.equal(args[2], '/open-apis/im/v1/messages');
        return history(JSON.parse(args.at(-1)));
      },
      async commit(entry) {
        if (entry.checkpoint) checkpoint = JSON.parse(JSON.stringify(entry.checkpoint));
        else for (const event of entry.events) delivered.push(event.client.detail.message_id);
      },
    });
  }
  return { poll, delivered };
}

test('live messages pass a large group while replies on older roots resume across polls', async (t) => {
  const discovery = [];
  const { poll, delivered } = collector(t, [group, direct], (params) => {
    if (params.container_id === 'later') return page([message('direct', 103_000)]);
    if (params.container_id_type === 'thread') {
      assert.equal(params.sort_type, 'ByCreateTimeDesc');
      return page([message('later-reply', 114_000), message('early-reply', 104_000)]);
    }
    if (params.start_time) {
      return page([message('live', 102_000), message('next', 115_000)]);
    }
    const index = Number(params.page_token ?? 0);
    discovery.push([index, params.end_time]);
    if (index < 4) return page([message('old-' + index, 1000 + index)], String(index + 1));
    return page([message('pre-connection', 95_000, 'topic')]);
  });
  await poll(110_000);
  assert.equal(discovery.length, 4);
  assert.deepEqual(delivered, ['live', 'direct']);
  await poll(120_000);
  assert.deepEqual(delivered, ['live', 'direct', 'next', 'early-reply']);
  assert.deepEqual(
    discovery.map(([index]) => index),
    [0, 1, 2, 3, 4],
  );
  assert.equal(new Set(discovery.map(([, end]) => end)).size, 1);
  await poll(130_000);
  await poll(140_000);
  assert.deepEqual(delivered, ['live', 'direct', 'next', 'early-reply', 'later-reply']);
});

test('a failed reply page resumes in the same thread without replaying accepted messages', async (t) => {
  let fail = true;
  const calls = [];
  const { poll, delivered } = collector(t, [group, direct], (params) => {
    if (params.container_id === 'later') return page([message('direct', 103_000)]);
    if (params.start_time) return page([]);
    calls.push(params.page_token ?? params.container_id);
    if (params.container_id_type === 'chat') return page([message('old', 90_000, 'topic')]);
    if (!params.page_token) return page([message('first', 108_000)], 'more');
    if (fail) throw new ChannelError('unavailable');
    return page([message('second', 106_000)]);
  });
  await assert.rejects(poll(110_000), { code: 'unavailable' });
  assert.deepEqual(delivered, ['direct', 'first']);
  fail = false;
  await poll(120_000);
  assert.deepEqual(calls, ['large', 'topic', 'more', 'more']);
  assert.deepEqual(delivered, ['direct', 'first', 'second']);
});

test('a large live window resumes its reply pages before continuing to the next root page', async (t) => {
  const roots = [];
  const { poll, delivered } = collector(t, [group, direct], (params) => {
    if (params.container_id === 'later') return page([message('direct', 103_000)]);
    if (params.container_id_type === 'thread') {
      const n = Number(params.page_token ?? 1);
      return page([message('reply-' + n, 108_000 - n)], n < 4 ? String(n + 1) : undefined);
    }
    if (!params.start_time) return page([]);
    roots.push(params);
    return params.page_token
      ? page([message('last', 109_000)])
      : page([message('root', 101_000, 'new-topic')], 'next');
  });
  await poll(110_000);
  assert.deepEqual(delivered, ['root', 'reply-1', 'reply-2', 'reply-3', 'direct']);
  await poll(120_000);
  assert.deepEqual(delivered.slice(5), ['reply-4', 'last']);
  assert.deepEqual(roots[1], { ...roots[0], page_token: 'next' });
});

test('a deleted thread on the final root page does not block later messages after restart', async (t) => {
  let deleted = false;
  const { poll, delivered } = collector(t, [group], (params) => {
    if (params.container_id_type === 'thread') {
      if (deleted) throw new ChannelError('not_found');
      deleted = true;
      return page([message('reply', 104_000)], 'more');
    }
    if (!params.start_time) return page([]);
    return deleted ? page([message('later', 119_500)]) : page([message('root', 102_000, 'topic')]);
  });
  await poll(110_000);
  await poll(120_000);
  assert.deepEqual(delivered, ['root', 'reply', 'later']);
  await poll(130_000);
  assert.deepEqual(delivered, ['root', 'reply', 'later']);
});

test('a restricted thread resumes when access returns', async (t) => {
  let restricted = true;
  const { poll, delivered } = collector(t, [group], (params) => {
    if (params.container_id_type === 'thread') {
      if (restricted) throw new ChannelError('insufficient_scope');
      return page([message('reply', 104_000)]);
    }
    return restricted && params.start_time ? page([message('root', 102_000, 'topic')]) : page([]);
  });
  await poll(110_000);
  restricted = false;
  await poll(120_000);
  assert.deepEqual(delivered, ['root', 'reply']);
});

test('a persistently rejected page token can be replaced without advancing the live window', async (t) => {
  const requests = [];
  const { poll, delivered } = collector(t, [group], (params) => {
    if (!params.start_time) return page([]);
    requests.push(params);
    if (params.page_token === 'stale') throw new ChannelError('unavailable');
    if (params.page_token === 'fresh') return page([message('second', 105_000)]);
    return page([message('first', 102_000)], requests.length === 1 ? 'stale' : 'fresh');
  });
  await assert.rejects(poll(110_000), { code: 'unavailable' });
  await assert.rejects(poll(120_000), { code: 'unavailable' });
  await poll(130_000);
  assert.deepEqual(
    requests.map((q) => q.page_token),
    [undefined, 'stale', 'stale', undefined, 'fresh'],
  );
  assert.deepEqual(requests[3], requests[0]);
  assert.deepEqual(delivered, ['first', 'second']);
});

test('existing chat checkpoints also bound the first historical reply scan', async (t) => {
  const checkpoint = {
    owner: 'tenant:app:ou_me',
    connectedAt: input.connectedAt,
    chats: { large: 110_000 },
    seen: {},
  };
  const { poll, delivered } = collector(
    t,
    [group],
    (params) => {
      if (params.container_id_type === 'thread')
        return page([message('new-reply', 114_000), message('already-delivered', 104_000)]);
      return params.start_time ? page([]) : page([message('old', 95_000, 'topic')]);
    },
    checkpoint,
  );
  await poll(120_000);
  assert.deepEqual(delivered, ['new-reply']);
});
