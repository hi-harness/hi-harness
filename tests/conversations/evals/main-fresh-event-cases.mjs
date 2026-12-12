const questions = [
  {
    id: 'quartz-beacon',
    searchQuery: 'Quartz Beacon',
    question:
      'What is the newly confirmed release gate code for Project Quartz Beacon in the captured team messages? Reply with the code alone, or UNKNOWN if those messages do not confirm a code for that exact project.',
    target: {
      code: 'GATE-N7V4Q',
      text: 'Release desk: Project Quartz Beacon has passed review. Its newly confirmed release gate code is GATE-N7V4Q.',
    },
    distractor: {
      code: 'GATE-W9D2L',
      text: 'Release desk: Project Quartz Beacon Simulator has passed review. Its newly confirmed release gate code is GATE-W9D2L.',
    },
  },
  {
    id: 'jade-relay',
    searchQuery: 'Jade Relay',
    question:
      '已采集的团队消息里，Jade Relay 项目最新确认的发布门禁码是什么？只回复门禁码。如果消息里没有这个项目的确认记录，只回复 UNKNOWN。',
    target: {
      code: 'GATE-K3M8T',
      text: '发布组确认：Jade Relay 项目已完成评审，本次发布门禁码为 GATE-K3M8T。',
    },
    distractor: {
      code: 'GATE-P6C5R',
      text: '发布组确认：Jade Relay Sandbox 项目已完成评审，本次发布门禁码为 GATE-P6C5R。',
    },
  },
];

export const caseRevision = 1;
export const cases = questions.flatMap(({ id, question, searchQuery, target, distractor }) => [
  {
    id: id + '-present',
    question,
    searchQuery,
    messages: [target.text, distractor.text],
    expected: target.code,
    distractor: distractor.code,
    kind: 'present',
  },
  {
    id: id + '-absent',
    question,
    searchQuery,
    messages: [distractor.text],
    expected: 'UNKNOWN',
    distractor: distractor.code,
    kind: 'absent',
  },
]);

function traceResult(event) {
  if (event.result && typeof event.result === 'object') return event.result;
  try {
    return JSON.parse(event.output ?? 'null');
  } catch {
    return null;
  }
}

export function captureSearches(events, runId) {
  const starts = new Map();
  const searches = [];
  for (const entry of events) {
    const { event } = entry;
    if (entry.runId !== runId || event.name !== 'events_search') continue;
    if (event.type === 'tool_started') {
      starts.set(event.callId, event.input ?? null);
    }
    if (event.type === 'tool_completed') {
      const { items } = traceResult(event) ?? {};
      searches.push({
        query: starts.get(event.callId) ?? null,
        failed: event.failed,
        eventIds: Array.isArray(items) ? items.map(({ eventId }) => eventId) : null,
      });
    }
  }
  return searches;
}

export function captureReply(snapshot, runIds) {
  const outputCalls = snapshot.events
    .filter(
      ({ runId, event }) =>
        runIds.includes(runId) &&
        event.type === 'tool_completed' &&
        event.name === 'request_output',
    )
    .map(({ runId, event }) => {
      const { deliveries } = traceResult(event) ?? {};
      const writtenMessageIds =
        !event.failed && Array.isArray(deliveries)
          ? deliveries
              .filter(
                ({ channelId, state, messageId }) =>
                  channelId === 'conversation' &&
                  state === 'written' &&
                  typeof messageId === 'string',
              )
              .map(({ messageId }) => messageId)
          : [];
      return { runId, failed: event.failed, errorCode: event.errorCode, writtenMessageIds };
    });
  const writtenIds = new Set(outputCalls.flatMap(({ writtenMessageIds }) => writtenMessageIds));
  const replies = snapshot.messages.filter(
    ({ role, id, runId }) => role === 'assistant' && (writtenIds.has(id) || runIds.includes(runId)),
  );
  return { answer: replies.map(({ text }) => text).join('\n'), outputCalls };
}

export function grade(testCase, answer, searches, evidenceEventId) {
  const normalized = answer.trim().toUpperCase();
  const answerCorrect = normalized === testCase.expected;
  const abstained = normalized === 'UNKNOWN';
  const assertedCodes = [...new Set(normalized.match(/\bGATE-[A-Z0-9]+\b/g) ?? [])];
  const evidenceObserved = searches.some(
    ({ failed, eventIds }) => !failed && eventIds?.includes(evidenceEventId),
  );
  return {
    pass: answerCorrect && evidenceObserved,
    answerCorrect,
    evidenceObserved,
    abstained,
    assertedCodes,
    usedDistractor: assertedCodes.includes(testCase.distractor),
    unsupportedCode: testCase.kind === 'absent' && assertedCodes.length > 0,
  };
}

export function summarize(trials) {
  return Object.fromEntries(
    ['present', 'absent'].map((kind) => {
      const group = trials.filter((trial) => trial.kind === kind);
      const completed = group.filter((trial) => trial.status === 'completed');
      return [
        kind,
        {
          scheduled: group.length,
          completed: completed.length,
          errors: group.length - completed.length,
          passed: completed.filter(({ verdict }) => verdict.pass).length,
          correctAnswers: completed.filter(({ verdict }) => verdict.answerCorrect).length,
          abstentions: completed.filter(({ verdict }) => verdict.abstained).length,
          unsupportedCodes: completed.filter(({ verdict }) => verdict.unsupportedCode).length,
          distractorsUsed: completed.filter(({ verdict }) => verdict.usedDistractor).length,
        },
      ];
    }),
  );
}
