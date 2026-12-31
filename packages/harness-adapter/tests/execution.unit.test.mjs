import { fixtureCapabilities } from './driver-capabilities.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Harness } from '@hi-harness/harness-adapter';

function setup(run) {
  const calls = [];
  const driver = {
    name: 'fixture',
    describeCapabilities: async () => fixtureCapabilities(),
    capabilities: { tools: true, systemPrompt: true, resume: true, events: true },
    create: async () => 'native-session',
    resume: async () => {},
    close: async () => {},
    dispose: async () => {},
    interrupt: async (...args) => {
      calls.push(['interrupt', ...args]);
    },
    steer: async (...args) => {
      calls.push(['steer', ...args]);
    },
    run: async (...args) => {
      calls.push(['run']);
      return run(...args);
    },
  };
  return { h: new Harness(driver), driver, calls };
}
const collect = async (events) => {
  const rows = [];
  for await (const event of events) rows.push(event);
  return rows;
};

test('receipt precedes completion; independent subscriptions and cursors have isolated payloads', async () => {
  const done = Promise.withResolvers();
  const { h } = setup(async (id, input, tool, signal, execution) => {
    execution.started('native-run');
    execution.emit({ type: 'text.delta', itemId: 'message', text: 'hello' });
    await done.promise;
    return { nativeId: 'native-run', status: 'completed', text: 'hello' };
  });
  const session = await h.createConversation();
  const handle = h.startRun(session.id, 'hello');
  const receipt = await handle.accepted;
  assert.equal(receipt.nativeRunId, 'native-run');
  receipt.nativeSessionId = 'do-not-trust-mutable-public-receipts';
  await h.steer(handle.id, 'new requirement');
  assert.throws(() => h.startRun(session.id, 'second'), /busy/);
  assert.throws(() => h.releaseRun(handle.id), /still observed/);
  const a = collect(handle.events());
  const b = collect(h.getRun(handle.id).events({ afterSequence: 1 }));
  done.resolve();
  assert.equal((await handle.result).status, 'completed');
  const first = await a,
    second = await b;
  assert.deepEqual(
    first.map((e) => e.type),
    ['run.accepted', 'run.started', 'text.delta', 'run.finished'],
  );
  assert.deepEqual(
    second.map((e) => e.sequence),
    [2, 3, 4],
  );
  first[2].text = 'changed';
  assert.equal((await collect(handle.events()))[2].text, 'hello');
  h.releaseRun(handle.id);
  assert.throws(() => h.getRun(handle.id), /not owned/);
  await h.dispose();
});

test('Policy approval resumes original tool once, duplicate calls and replies cannot duplicate effects', async () => {
  let sideEffects = 0;
  const { h, calls } = setup(async (id, input, invoke, signal, execution) => {
    execution.started('one');
    const [a, b] = await Promise.all([invoke('send', {}, 'call'), invoke('send', {}, 'call')]);
    assert.deepEqual(a, b);
    return { nativeId: 'one', status: 'completed', text: JSON.stringify(a) };
  });
  h.mount({
    id: 'business',
    version: '1',
    tools: [
      {
        name: 'send',
        description: 'Synthetic side effect',
        inputSchema: { type: 'object' },
        execute: async () => {
          sideEffects++;
          return 'sent';
        },
      },
    ],
  });
  const session = await h.createConversation();
  const handle = h.startRun(session.id, 'send', { authorizeTool: async () => 'ask' });
  const events = [];
  for await (const event of handle.events()) {
    events.push(event);
    if (event.type === 'approval.requested') {
      assert.equal(sideEffects, 0);
      assert.equal(event.request.source, 'tool');
      assert.throws(() => h.respondApproval('another-run', event.request.id, 'allow'), /not owned/);
      h.respondApproval(handle.id, event.request.id, 'allow');
      assert.throws(
        () => h.respondApproval(handle.id, event.request.id, 'allow'),
        /already answered/,
      );
    }
  }
  assert.equal((await handle.result).status, 'completed');
  assert.equal(sideEffects, 1);
  assert.equal(calls.filter(([method]) => method === 'run').length, 1);
  assert.equal(events.filter((e) => e.type === 'tool.started').length, 1);
  assert.equal(events.filter((e) => e.type === 'tool.completed').length, 1);
  await h.dispose();
});

for (const action of ['deny', 'interrupt'])
  test(`pending business tool ${action} never performs side effects`, async () => {
    let effects = 0;
    const { h, calls } = setup(async (id, input, invoke, signal, execution) => {
      execution.started('one');
      await assert.rejects(invoke('send', {}, 'call'));
      return { nativeId: 'one', status: signal.aborted ? 'cancelled' : 'completed', text: '' };
    });
    h.mount({
      id: 'business',
      version: '1',
      tools: [
        {
          name: 'send',
          description: 'Synthetic',
          inputSchema: { type: 'object' },
          execute: async () => {
            effects++;
            return null;
          },
        },
      ],
    });
    const s = await h.createConversation();
    const handle = h.startRun(s.id, 'send', { authorizeTool: async () => 'ask' });
    for await (const event of handle.events())
      if (event.type === 'approval.requested') {
        if (action === 'deny') h.respondApproval(handle.id, event.request.id, 'deny');
        else assert.deepEqual(await h.interrupt(handle.id), { status: 'accepted' });
      }
    await handle.result;
    assert.equal(effects, 0);
    assert.equal(
      calls.filter(([method]) => method === 'interrupt').length,
      action === 'interrupt' ? 1 : 0,
    );
    await h.dispose();
  });

for (const accepted of [true, false])
  test(`approval received during ${accepted ? 'an accepted' : 'a refused'} interrupt`, async () => {
    const done = Promise.withResolvers();
    let decision;
    const { h, driver } = setup(async (_id, _input, _invoke, signal, execution) => {
      driver.interrupt = async () => {
        decision = execution.approve({
          id: 'approval',
          source: 'native',
          scope: 'session',
          continuation: 'native-followup',
          kind: 'command',
          callId: 'call',
          details: {},
        });
        if (!accepted) throw new Error('Interrupt refused');
      };
      execution.started('one');
      await done.promise;
      return { nativeId: 'one', status: signal.aborted ? 'cancelled' : 'completed', text: '' };
    });
    const handle = h.startRun((await h.createConversation()).id, 'hello');
    const events = collect(handle.events());
    const deny = () => h.respondApproval(handle.id, 'approval', 'deny');
    try {
      if (accepted) {
        assert.deepEqual(await h.interrupt(handle.id), { status: 'accepted' });
        assert.throws(deny, /expired/);
      } else {
        await assert.rejects(h.interrupt(handle.id), /Interrupt refused/);
        await deny();
      }
      assert.equal(await decision, 'deny');
      assert.throws(() => h.releaseRun(handle.id), /still observed/);
    } finally {
      done.resolve();
      await handle.result;
      await h.dispose();
    }
    assert.deepEqual(
      (await events)
        .filter((event) => event.type === 'approval.resolved')
        .map((event) => event.decision),
      [accepted ? 'expired' : 'deny'],
    );
  });

test('unsupported steer returns next-turn disposition without sending or enqueueing another run', async () => {
  const done = Promise.withResolvers();
  const { h, driver, calls } = setup(async (id, input, invoke, signal, execution) => {
    execution.started('one');
    await done.promise;
    return { nativeId: 'one', status: 'completed', text: '' };
  });
  delete driver.steer;
  const handle = h.startRun((await h.createConversation()).id, 'hello');
  assert.deepEqual(await h.steer(handle.id, 'later'), {
    status: 'not_supported',
    disposition: 'next-turn',
  });
  done.resolve();
  await handle.result;
  assert.deepEqual(calls, [['run']]);
  await h.dispose();
});

test('event overflow fails explicitly; aborted subscription never stops native execution', async () => {
  const go = Promise.withResolvers(),
    done = Promise.withResolvers();
  const { h, calls } = setup(async (id, input, invoke, signal, execution) => {
    execution.started('one');
    await go.promise;
    for (let i = 0; i < 1100; i++) execution.emit({ type: 'text.delta', itemId: 'one', text: 'x' });
    await done.promise;
    return { nativeId: 'one', status: 'completed', text: '' };
  });
  const handle = h.startRun((await h.createConversation()).id, 'hello');
  await handle.accepted;
  await assert.rejects(collect(handle.events({ signal: AbortSignal.abort() })), /abort/i);
  go.resolve();
  done.resolve();
  await handle.result;
  await assert.rejects(collect(handle.events()), /gap/);
  await assert.rejects(collect(handle.events({ afterSequence: -1 })), /cursor/);
  assert.deepEqual(calls, [['run']]);
  await h.dispose();
});

test('lost acknowledgement finishes observation as unknown, locks session and never resubmits', async () => {
  const { h, calls } = setup(async () => ({
    nativeId: 'possible-native-run',
    status: 'unknown',
    text: '',
  }));
  const session = await h.createConversation();
  const handle = h.startRun(session.id, 'hello');
  assert.equal((await handle.accepted).status, 'unknown');
  assert.equal((await handle.result).status, 'unknown');
  assert.equal((await collect(handle.events())).at(-1).type, 'run.unknown');
  assert.equal(h.getSession(session.id).outcomeUnknown, true);
  assert.throws(() => h.startRun(session.id, 'again'), /reconciliation/);
  assert.deepEqual(calls, [['run']]);
  await h.dispose();
});

test('tracked steer isolates attempts, preserves early confirmation over late unknown, and rejects void fallback', async () => {
  const done = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const release = Promise.withResolvers();
  let sends = 0;
  let steerMode = 'void';
  let execRef;
  const { h, driver } = setup(async (_id, _input, _invoke, _signal, execution) => {
    execRef = execution;
    execution.started('one');
    await done.promise;
    return { nativeId: 'one', status: 'completed', text: 'ok' };
  });
  driver.steer = async (_sid, _rid, _input, options) => {
    sends++;
    if (steerMode === 'void') {
      sent.resolve();
      await release.promise;
      return undefined;
    }
    execRef.emit({
      type: 'steer.updated',
      inputId: options.inputId,
      attemptId: options.attemptId,
      receipt: { status: 'accepted' },
    });
    // Late unknown return must not overwrite earlier accepted event.
    return { status: 'unknown' };
  };

  const session = await h.createConversation();
  const handle = h.startRun(session.id, 'hello');
  await handle.accepted;

  // Void driver on tracked path must NOT default to accepted.
  const first = h.steer(handle.id, 'm1', { inputId: 'msg-1', attemptId: 'att-1' });
  await sent.promise;
  assert.deepEqual(await h.steer(handle.id, 'm1', { inputId: 'msg-1', attemptId: 'att-1' }), {
    status: 'unknown',
  });
  release.resolve();
  assert.deepEqual(await first, { status: 'unknown' });
  assert.deepEqual(await h.steer(handle.id, 'm1', { inputId: 'msg-1', attemptId: 'retry' }), {
    status: 'unknown',
  });
  assert.equal(sends, 1);

  // Wrong attemptId event is ignored; matching attemptId event wins over late unknown return.
  steerMode = 'early-event';
  execRef.emit({
    type: 'steer.updated',
    inputId: 'msg-1',
    attemptId: 'stale-attempt',
    receipt: { status: 'not_supported', disposition: 'next-turn', reason: 'stale' },
  });
  assert.deepEqual(await h.steer(handle.id, 'm2', { inputId: 'msg-2', attemptId: 'att-2' }), {
    status: 'accepted',
  });
  assert.equal(sends, 2);

  // Duplicate retry of same confirmed inputId returns confirmed receipt without re-calling driver.
  assert.deepEqual(await h.steer(handle.id, 'm2', { inputId: 'msg-2', attemptId: 'att-2' }), {
    status: 'accepted',
  });

  done.resolve();
  await handle.result;
  for (const [inputId, attemptId, status] of [
    ['msg-1', 'att-1', 'unknown'],
    ['msg-2', 'att-2', 'accepted'],
  ]) {
    assert.deepEqual(
      await h.steer(handle.id, inputId === 'msg-1' ? 'm1' : 'm2', { inputId, attemptId }),
      { status },
    );
  }
  assert.equal(sends, 2);
  h.releaseRun(handle.id);
  await h.dispose();
});

test('replaying a rejected attempt after a second rejection never sends it again', async (t) => {
  const done = Promise.withResolvers();
  const { h, driver } = setup(async (_id, _input, _invoke, _signal, execution) => {
    execution.started('one');
    await done.promise;
    return { nativeId: 'one', status: 'completed', text: 'ok' };
  });
  t.after(async () => {
    done.resolve();
    await handle.result;
    await h.dispose();
  });
  const attempts = [];
  driver.steer = async (_sid, _rid, _input, { attemptId }) => {
    attempts.push(attemptId);
    return { status: 'not_supported', disposition: 'next-turn', reason: attemptId };
  };
  const session = await h.createConversation();
  const handle = h.startRun(session.id, 'hello');
  await handle.accepted;
  for (const attemptId of ['first', 'second', 'first']) {
    const receipt = await h.steer(handle.id, 'correct', { inputId: 'msg', attemptId });
    assert.equal(receipt.reason, attemptId);
  }
  assert.deepEqual(attempts, ['first', 'second']);
});
