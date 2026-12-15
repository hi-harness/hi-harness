import { createEventDecisionService } from '../../packages/events/dist/index.js';
export async function execute({ snapshot, provider }, { event, receivedAt }, { trace }) {
  const common = { stage: 'event-judge', requestId: event.request_id, source: 'decision-service' };
  for (const rule of snapshot.routing_rules)
    trace('judge.candidate', { ...common, target: rule.target.id });
  // Distinguish configured candidates from questions that actually reached the provider.
  const observedProvider = {
    supportsMemoryQuestion: provider.supportsMemoryQuestion,
    async evaluate(context, ...args) {
      for (const { id, target } of context.questions)
        trace('judge.question', {
          ...common,
          questionId: id,
          target: target.id,
          source: 'provider',
        });
      const answers = await provider.evaluate(context, ...args);
      for (const { id, target } of context.questions)
        trace('judge.answer', {
          ...common,
          questionId: id,
          target: target.id,
          action: answers[id],
          source: 'provider',
        });
      return answers;
    },
  };
  const result = await createEventDecisionService(observedProvider).decide({
    ...snapshot,
    batch_id: event.request_id,
    events: [{ event, receive_timestamp: receivedAt }],
  });
  if (result.status !== 'decided') {
    trace('judge.unavailable', { ...common, reason: result.reason });
    return { observation: { complete: false, reason: result.reason } };
  }
  for (const { decision_result: d } of result.batch.events)
    trace('judge.decision', { ...common, target: d.target.id, action: d.tag });
  return {
    observation: { complete: true, decisions: result.batch.events.map((e) => e.decision_result) },
  };
}
