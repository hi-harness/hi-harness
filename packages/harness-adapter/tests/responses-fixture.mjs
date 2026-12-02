import assert from 'node:assert/strict';

/** Inject a model-side failure or cancellable stream; never alter native control responses. */
export async function injectModelFault(res, fault) {
  if (!fault.mode) return false;
  fault.requests = (fault.requests ?? 0) + 1;
  if (fault.mode === 'fail') {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        error: { type: 'invalid_request_error', message: 'Synthetic rejected request' },
      }),
    );
  } else {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': synthetic pending response\n\n');
    fault.arrived?.();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5000);
      res.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    res.end();
  }
  return true;
}
export async function verifyNativeFailures(h, id, fault) {
  const before = fault.requests ?? 0;
  await assert.rejects(h.run(id, 'Never dispatch', { signal: AbortSignal.abort() }));
  assert.equal(fault.requests ?? 0, before);
  fault.mode = 'wait';
  const arrived = new Promise((resolve) => {
    fault.arrived = resolve;
  });
  const controller = new AbortController();
  const cancelled = h.run(id, 'Wait for cancellation', { signal: controller.signal });
  try {
    await Promise.race([
      arrived,
      cancelled.then(() => {
        throw new Error('Native execution ended before the cancellation fixture opened');
      }),
    ]);
  } finally {
    controller.abort();
  }
  assert.equal((await cancelled).status, 'cancelled', 'native terminal acknowledgement required');
  assert.equal(h.getSession(id).outcomeUnknown, false);
  fault.mode = 'fail';
  assert.equal((await h.run(id, 'Return the native failure')).status, 'failed');
  assert.equal(h.getSession(id).outcomeUnknown, false);
  fault.mode = undefined;
}

/** Synthetic wire events, never a replacement for real model acceptance. */
export function sendSyntheticResponse(res, item, id) {
  let sequence = 0;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, data) =>
    res.write(
      'event: ' +
        type +
        '\ndata: ' +
        JSON.stringify({ type, sequence_number: sequence++, ...data }) +
        '\n\n',
    );
  send('response.created', {
    response: { id, object: 'response', status: 'in_progress', output: [] },
  });
  send('response.output_item.added', {
    output_index: 0,
    item: {
      ...item,
      status: 'in_progress',
      ...(item.type === 'function_call'
        ? { arguments: '' }
        : item.type === 'message'
          ? { content: [] }
          : {}),
    },
  });
  if (item.type === 'function_call') {
    send('response.function_call_arguments.delta', {
      item_id: item.id,
      output_index: 0,
      delta: item.arguments,
    });
    send('response.function_call_arguments.done', {
      item_id: item.id,
      output_index: 0,
      arguments: item.arguments,
    });
  } else if (item.type === 'message') {
    send('response.content_part.added', {
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
    send('response.output_text.delta', {
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: item.content[0].text,
    });
    send('response.output_text.done', {
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      text: item.content[0].text,
    });
  }
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', {
    response: {
      id,
      object: 'response',
      status: 'completed',
      output: [item],
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
    },
  });
  res.end();
}

/** Native process acceptance: consume public events while Policy answers the original tool call. */
export async function exerciseExecution(h, sessionId, input) {
  const handle = h.startRun(sessionId, input, { authorizeTool: async () => 'ask' });
  const events = [];
  const subscription = (async () => {
    for await (const event of handle.events()) {
      events.push(event);
      if (event.type === 'approval.requested' && event.request.source === 'tool')
        h.respondApproval(handle.id, event.request.id, 'allow');
    }
  })();
  const receipt = await handle.accepted;
  assert.equal(receipt.status, 'accepted');
  assert.ok(receipt.nativeRunId);
  const result = await handle.result;
  await subscription;
  assert.equal(result.nativeId, receipt.nativeRunId);
  assert.ok(events.some((e) => e.type === 'text.delta' || e.type === 'text.replace'));
  assert.ok(events.some((e) => e.type === 'tool.started'));
  assert.ok(events.some((e) => e.type === 'tool.completed'));
  assert.equal(events.at(-1).type, 'run.finished');
  assert.deepEqual(
    events.map((e) => e.sequence),
    events.map((_, i) => i + 1),
  );
  h.releaseRun(handle.id);
  return { result, events, receipt };
}

/** Assert native cancellation by public SDK Run ID, independently of the dispatch Promise. */
export async function verifyNativeInterrupt(h, sessionId, fault) {
  fault.mode = 'wait';
  const arrived = new Promise((resolve) => {
    fault.arrived = resolve;
  });
  const run = h.startRun(sessionId, 'Wait for cancellation by Run ID.');
  try {
    const receipt = await run.accepted;
    await Promise.race([
      arrived,
      run.result.then(() => {
        throw new Error('Run ended before control');
      }),
    ]);
    assert.deepEqual(await h.interrupt(run.id), { status: 'accepted' });
    const result = await run.result;
    assert.equal(result.nativeId, receipt.nativeRunId);
    assert.equal(result.status, 'cancelled');
    assert.equal(h.getSession(sessionId).outcomeUnknown, false);
  } finally {
    fault.mode = undefined;
    fault.arrived = undefined;
  }
  h.releaseRun(run.id);
}
