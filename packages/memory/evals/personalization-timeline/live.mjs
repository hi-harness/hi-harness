// Explicit opt-in only. The default contract replay makes no external calls.
import assert from 'node:assert/strict';
import { open } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { infer } from '../longmemeval-s/ablation/inference.mjs';
import { sources, probe, unrelatedProbe } from './cases.mjs';
import { messageText, organizerInput, streamReply } from './scripted-model.mjs';
import { profileId, projectionReady, startReplay, waitForTeachingWindow } from './runtime.mjs';

const model = 'gpt-6-luna';
const file = process.argv[2];
assert(file, 'Pass a new local JSONL path for the synthetic live run');
test('collect a model trace for manual grading', { timeout: 1_200_000 }, async (t) => {
  const log = await open(file, 'wx', 0o600);
  t.after(() => log.close());
  const save = (row) => log.writeFile(JSON.stringify(row) + '\n');
  const processed = new Set();
  let step;
  const answers = new Map();
  let calls = 0;
  async function invoke(stage, prompt) {
    assert(++calls <= 18, 'model call budget exhausted');
    const checkpoint = step;
    const result = await infer(
      prompt,
      model,
      AbortSignal.any([t.signal, AbortSignal.timeout(120_000)]),
    );
    await save({ step: checkpoint, stage, model, prompt, ...result });
    return result.text;
  }

  async function complete(body, response) {
    const last = body.messages.at(-1);
    const prompt = messageText(last);
    if (body.stream) {
      const isProbe =
        last.role === 'user' &&
        body.tools?.some((tool) => tool.function?.name === 'memory_search_local') &&
        (prompt.includes(probe) || prompt.includes(unrelatedProbe));
      if (!isProbe) return streamReply(body, response, 'Acknowledged.');
      const id = step;
      const reply = await invoke('reader', prompt);
      answers.set(id, reply);
      return streamReply(body, response, reply);
    }
    const payload = organizerInput(body);
    let content = 'Garden digest';
    if (payload) {
      // Keep evaluation probes out of future memory. Only the synthetic teaching
      // turns and their assistant acknowledgements are eligible for organization.
      const teaching = payload.sessions.filter(
        (x) => x.role === 'user' && Object.values(sources).includes(x.text),
      );
      if (teaching.length) {
        assert.equal(
          payload.sessions.filter((x) => x.role === 'user').length,
          teaching.length,
          'a probe appeared in a teaching batch',
        );
      }
      if (payload.global_memories || teaching.length) {
        content = await invoke(payload.global_memories ? 'index' : 'organizer', prompt);
        for (const item of teaching) processed.add(item.sourceId);
      } else content = '[]';
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
  }

  const { chat, send, select, service } = await startReplay(t, complete);
  const main = await select((await chat.main(profileId)).conversationId);
  const sessions = new Set();
  const entries = async () => (await chat.memoryEntries({ limit: 50 })).items;
  async function observe(id, question) {
    step = id;
    const conversation = await select(
      (await chat.createHistoryDraft(profileId, id)).conversationId,
    );
    assert.notEqual(conversation, main);
    const rows = await entries();
    const { run, nativeSessionId, reply } = await send(
      conversation,
      question,
      'live-' + id,
      150_000,
    );
    assert(reply && nativeSessionId && !sessions.has(nativeSessionId));
    assert.equal(
      reply.trim(),
      answers.get(id)?.trim(),
      'Pi must deliver the model response for this checkpoint',
    );
    sessions.add(nativeSessionId);
    await save({
      step,
      stage: 'observation',
      nativeSessionId,
      runId: run.runId,
      reply,
      records: rows.map(({ memoryId, revision, title, content, evidence, review }) => ({
        memoryId,
        revision,
        title,
        content,
        evidence,
        resident: review.promoted,
      })),
      recalled: run.recalledMemories ?? [],
    });
    t.diagnostic(id + ' observed with ' + rows.length + ' stored records');
  }
  const cleanText = (await chat.memory('user')).text;
  await observe('baseline', probe);
  for (const [id, keys] of [
    ['learned', ['preference', 'responsibility', 'oneOff', 'attributed']],
    ['confirmed', ['confirmation']],
    ['corrected', ['correction']],
    ['withdrawn', ['withdrawal']],
  ]) {
    step = id;
    if (keys.length > 1) await waitForTeachingWindow();
    const previous = await entries();
    const ids = [];
    for (const key of keys) {
      const { messageId } = await send(main, sources[key], key);
      ids.push('message:' + messageId);
    }
    await t.waitFor(() => assert.ok(ids.every((key) => processed.has(key))), {
      timeout: 210_000,
      interval: 500,
    });
    // A generated response alone is not proof that storage has committed.
    const deadline = Date.now() + 30_000;
    for (;;) {
      const current = await entries();
      if (projectionReady(previous, current, await chat.memory('user'), cleanText)) break;
      if (Date.now() >= deadline) {
        await save({ step, stage: 'projection_unverified' });
        t.diagnostic(id + ' projection not confirmed');
        break;
      }
      await delay(500, undefined, { signal: t.signal });
    }
    await observe(id, probe);
    if (id === 'learned') await observe('unrelated', unrelatedProbe);
  }
  await t.waitFor(async () => assert.equal(await service.tryPauseForRestart(), true), {
    timeout: 10_000,
  });
});
