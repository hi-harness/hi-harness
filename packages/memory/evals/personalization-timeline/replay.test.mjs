import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkpoints, probe, readProbe, searchProbe, sources, unrelatedProbe } from './cases.mjs';
import { messageText, organizerInput, scriptedCompletion } from './scripted-model.mjs';
import { profileId, projectionReady, startReplay, waitForTeachingWindow } from './runtime.mjs';

const pathFor = ({ memoryId }) => `local/generated:${memoryId}`;

function toolResult(requests, callId) {
  const last = requests
    .map(({ messages }) => messages.at(-1))
    .find((message) => message.role === 'tool' && message.tool_call_id === callId);
  assert.ok(last, `missing engine-visible result of ${callId}`);
  return JSON.parse(messageText(last).replace(/^Error: /u, ''));
}

test('live collection waits for profile publication after a withdrawal', () => {
  const duty = { memoryId: 'duty', revision: 1, review: { promoted: false } };
  const preference = { memoryId: 'format', revision: 1, global: true, review: { promoted: true } };
  const previous = [preference, duty];
  const pending = { text: 'Manual profile\nOld format', profileEntries: [] };
  const published = { text: 'Manual profile\n', profileEntries: [] };
  assert.equal(projectionReady(previous, [duty], pending, 'Manual profile'), false);
  assert.equal(projectionReady(previous, [duty], published, 'Manual profile'), true);
  assert.equal(projectionReady([duty], previous, pending, 'Manual profile'), false);
  assert.equal(
    projectionReady(
      [duty],
      previous,
      { ...pending, profileEntries: [preference] },
      'Manual profile',
    ),
    true,
  );
});

test(
  'cross-session memory personalization timeline with scripted models',
  { timeout: 540_000 },
  async (t) => {
    const { chat, select, send, requests, assessments, service } = await startReplay(
      t,
      scriptedCompletion,
    );
    const main = await select((await chat.main(profileId)).conversationId);
    const teach = async (id) => send(main, sources[id], id);
    const entries = async () => (await chat.memoryEntries({ limit: 50 })).items;
    let active;
    let responsibility;
    const nativeSessions = new Set();
    function assertSourceBatch(turns) {
      const ids = turns.map(({ messageId }) => `message:${messageId}`);
      assert.ok(
        requests
          .map(organizerInput)
          .some((input) =>
            ids.every((id) =>
              input?.sessions.some(({ role, sourceId }) => role === 'user' && sourceId === id),
            ),
          ),
        'the organizer must see these direct user turns together',
      );
    }

    for (const step of checkpoints) {
      await t.test(step.id, async (t) => {
        let retiredPath;
        const resident = step.id === 'confirmed' || step.id === 'corrected';
        const evidenceFor = (turn, key) => ({
          sourceId: `message:${turn.messageId}`,
          quote: sources[key],
        });
        // Wait for the write, then check its semantics outside the polling loop.
        async function waitForWrite(turn, ...others) {
          const docs = await t.waitFor(
            async () => {
              const rows = await entries();
              assert.ok(
                rows.some((doc) =>
                  doc.evidence.some((e) => e.sourceId === `message:${turn.messageId}`),
                ),
              );
              return rows;
            },
            { timeout: 90_000, interval: 500 },
          );
          assert.equal(docs.length, 2, 'expected one preference and one responsibility');
          assertSourceBatch([turn, ...others]);
          return docs;
        }
        if (step.id === 'learned') {
          await waitForTeachingWindow();
          const preference = await teach('preference');
          const owner = await teach('responsibility');
          const oneOff = await teach('oneOff');
          const attributed = await teach('attributed');
          nativeSessions.add(preference.nativeSessionId);
          const docs = await waitForWrite(preference, owner, oneOff, attributed);
          active = docs.find(({ title }) => title === 'Digest format');
          responsibility = docs.find(({ title }) => title === 'Field Support');
          assert.deepEqual(active.evidence, [evidenceFor(preference, 'preference')]);
          assert.deepEqual(responsibility.evidence, [evidenceFor(owner, 'responsibility')]);
          assert.equal(active.global, false, 'one statement cannot promote the preference');
          assert.equal(active.review.promoted, false);
          assert.equal(
            responsibility.review.promoted,
            false,
            'the assignment belongs to Field Support',
          );
        }
        if (step.id === 'confirmed') {
          const confirmation = await teach('confirmation');
          const docs = await waitForWrite(confirmation);
          const edited = docs.find((doc) => doc.memoryId === active.memoryId);
          assert.ok(
            edited && edited.revision > active.revision,
            'confirmation must update the same record',
          );
          assert.deepEqual(edited.evidence, [
            ...active.evidence,
            evidenceFor(confirmation, 'confirmation'),
          ]);
          assert.equal(
            edited.global,
            true,
            'two independent statements should promote the preference',
          );
          active = edited;
        }
        if (step.id === 'corrected') {
          retiredPath = pathFor(active);
          const correction = await teach('correction');
          const docs = await waitForWrite(correction);
          assert.ok(
            !docs.some((doc) => doc.memoryId === active.memoryId),
            'stale record survived conflict removal',
          );
          active = docs.find((doc) => doc.title === 'Digest format');
          assert.deepEqual(active.evidence, [evidenceFor(correction, 'correction')]);
          assert.equal(active.global, true, 'a direct correction replaces a resident preference');
        }
        if (step.id === 'withdrawn') {
          const withdrawal = await teach('withdrawal');
          retiredPath = pathFor(active);
          const docs = await t.waitFor(
            async () => {
              const rows = await entries();
              assert.ok(!rows.some((doc) => doc.memoryId === active.memoryId));
              return rows;
            },
            { timeout: 90_000, interval: 500 },
          );
          assertSourceBatch([withdrawal]);
          assert.deepEqual(
            docs.map((doc) => doc.memoryId),
            [responsibility.memoryId],
          );
          active = undefined;
        }
        // USER.md is projected after the record transaction.
        const { text: profileFile } = await t.waitFor(
          async () => {
            const file = await chat.memory('user');
            if (resident) assert.ok(file.text.includes(step.format));
            if (step.id === 'withdrawn') assert.ok(!file.text.includes('PARAGRAPH'));
            return file;
          },
          { timeout: 20_000, interval: 200 },
        );
        assert.ok(!profileFile.includes('IRRIGATION'));
        for (const tag of [...step.retired, 'BULLETS', 'CHECKLIST', 'EVENTS'])
          assert.ok(!profileFile.includes(tag));
        if (!resident) assert.ok(!profileFile.includes('MATRIX'));
        const conversationId = await select(
          (await chat.createHistoryDraft(profileId, step.id)).conversationId,
        );
        assert.notEqual(conversationId, main);
        const from = requests.length;
        const beforeAssess = assessments.length;
        const { run, nativeSessionId, reply, messageId } = await send(
          conversationId,
          probe,
          'probe-' + step.id,
        );
        assert.ok(
          nativeSessionId && !nativeSessions.has(nativeSessionId),
          'probe must start a fresh native session',
        );
        nativeSessions.add(nativeSessionId);
        const modelRequest = requests
          .slice(from)
          .find(
            ({ stream, messages, tools }) =>
              stream &&
              tools?.some(({ function: fn }) => fn.name === 'memory_search_local') &&
              messages.at(-1)?.role === 'user' &&
              messageText(messages.at(-1)).includes(probe),
          );
        assert.ok(modelRequest, 'missing probe input at the Pi model boundary');
        const input = modelRequest.messages.map(messageText).join('\n');
        const profile = /<current_user_profile>([\s\S]*?)<\/current_user_profile>/u.exec(
          messageText(modelRequest.messages.at(-1)),
        )?.[1];
        const candidates = assessments.slice(beforeAssess).flat();
        const injected = run.recalledMemories ?? [];
        const recall =
          /<memory source="recall">([\s\S]*?)<\/memory>/u.exec(
            messageText(modelRequest.messages.at(-1)),
          )?.[1] ?? '';

        t.diagnostic(
          JSON.stringify({
            case: step.id,
            conversationId,
            triggerMessageId: messageId,
            sessionId: run.sessionId,
            nativeSessionId,
            runId: run.runId,
            activeRecord: active && {
              memoryId: active.memoryId,
              revision: active.revision,
              sourceIds: active.evidence.map(({ sourceId }) => sourceId),
            },
            candidateIds: candidates.map(({ memoryId }) => memoryId),
            injectedPaths: injected.map(({ path }) => path),
            profileTags:
              profile?.match(/MATRIX|PARAGRAPH|IRRIGATION|BULLETS|CHECKLIST|EVENTS/gu) ?? [],
            reply,
          }),
        );

        for (const text of Object.values(sources))
          assert.ok(!input.includes(text), 'a raw teaching turn leaked into the probe');
        for (const tag of [...step.retired, 'BULLETS', 'CHECKLIST', 'EVENTS']) {
          assert.ok(!profile?.includes(tag), `unexpected profile tag ${tag}`);
          assert.ok(!recall.includes(tag), `unexpected recall tag ${tag} in Pi input`);
          assert.ok(
            ![
              ...candidates.map(({ content }) => content),
              ...injected.map(({ excerpt }) => excerpt),
            ].some((content) => content.includes(tag)),
            `unexpected recalled tag ${tag}`,
          );
        }
        assert.ok(!profile?.includes('IRRIGATION'));
        if (resident) {
          assert.ok(
            profile?.includes(step.format),
            'resident preference missing at the model boundary',
          );
          assert.ok(!recall.includes(step.format), 'resident preference duplicated in recall');
        } else {
          assert.ok(!profile?.includes('MATRIX') && !profile?.includes('PARAGRAPH'));
        }
        const expected = [responsibility, !resident && active].filter(Boolean);
        const expectedPaths = expected.map(pathFor).sort();
        assert.deepEqual(candidates.map((c) => c.memoryId).sort(), expectedPaths);
        assert.deepEqual(injected.map((x) => x.path).sort(), expectedPaths);
        for (const doc of expected) {
          const path = pathFor(doc);
          const tag = doc === responsibility ? step.owner : step.format;
          assert.ok(
            // Situational preferences carry an applicability reminder before the stored text.
            candidates.some((c) => c.memoryId === path && c.content.endsWith(doc.content)),
            'missing candidate ' + doc.title,
          );
          assert.ok(
            injected.find((i) => i.path === path)?.excerpt.includes(tag),
            'missing injection ' + doc.title,
          );
          assert.ok(
            recall.includes(path) && recall.includes(tag),
            'missing recall input ' + doc.title,
          );
        }
        assert.equal(reply, `FORMAT=${step.format} OWNER=${step.owner}`);

        if (step.id === 'learned') {
          const other = await select(
            (await chat.createHistoryDraft(profileId, 'unrelated')).conversationId,
          );
          const before = requests.length;
          const result = await send(other, unrelatedProbe, 'unrelated');
          assert.ok(result.nativeSessionId && !nativeSessions.has(result.nativeSessionId));
          nativeSessions.add(result.nativeSessionId);
          assert.deepEqual(result.run.recalledMemories ?? [], []);
          const unrelated = requests
            .slice(before)
            .find(
              ({ stream, messages, tools }) =>
                stream &&
                tools?.some(({ function: fn }) => fn.name === 'memory_search_local') &&
                messages.at(-1)?.role === 'user' &&
                messageText(messages.at(-1)).includes(unrelatedProbe),
            );
          assert.ok(unrelated, 'missing unrelated task at the Pi model boundary');
          assert.doesNotMatch(
            messageText(unrelated.messages.at(-1)),
            /MATRIX|IRRIGATION|BULLETS|CHECKLIST|EVENTS/u,
          );
          t.diagnostic(
            JSON.stringify({
              case: 'unrelated',
              runId: result.run.runId,
              nativeSessionId: result.nativeSessionId,
              injectedPaths: [],
            }),
          );
        }

        // Explicit tool probes run after grading the unassisted reply.
        const search = await send(conversationId, searchProbe, 'search-' + step.id);
        const { items } = toolResult(requests.slice(from), 'digest-search');
        assert.deepEqual(
          items.map(({ memoryId, revision, readPath }) => ({ memoryId, revision, readPath })),
          active
            ? [{ memoryId: active.memoryId, revision: active.revision, readPath: pathFor(active) }]
            : [],
        );
        if (active) {
          const read = await send(conversationId, readProbe(items[0].readPath), 'read-' + step.id);
          const result = toolResult(requests.slice(from), 'digest-read');
          assert.equal(result.text, active.content);
          assert.equal(result.revision, active.revision);
          t.diagnostic(
            JSON.stringify({
              case: step.id,
              searchRunId: search.run.runId,
              readRunId: read.run.runId,
              readPath: items[0].readPath,
              revision: result.revision,
            }),
          );
        } else {
          t.diagnostic(
            JSON.stringify({ case: step.id, searchRunId: search.run.runId, matches: items.length }),
          );
        }

        if (retiredPath) {
          const beforeStaleRead = requests.length;
          const staleRead = await send(
            conversationId,
            readProbe(retiredPath),
            'read-retired-' + step.id,
          );
          assert.deepEqual(toolResult(requests.slice(beforeStaleRead), 'digest-read'), {
            source: 'local',
            status: 'not_found',
            path: retiredPath,
          });
          t.diagnostic(
            JSON.stringify({
              case: step.id,
              readRunId: staleRead.run.runId,
              stalePath: retiredPath,
              status: 'not_found',
            }),
          );
        }
      });
    }
    await t.waitFor(async () => assert.equal(await service.tryPauseForRestart(), true), {
      timeout: 10_000,
    });
  },
);
