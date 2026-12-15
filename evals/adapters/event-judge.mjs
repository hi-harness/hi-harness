import { createEventDecisionService } from '../../packages/events/dist/index.js';
export async function execute({ snapshot, provider }, { event, receivedAt }) {
  const result = await createEventDecisionService(provider).decide({
    ...snapshot,
    batch_id: event.request_id,
    events: [{ event, receive_timestamp: receivedAt }],
  });
  if (result.status !== 'decided')
    return { observation: { complete: false, reason: result.reason } };
  return {
    observation: { complete: true, decisions: result.batch.events.map((e) => e.decision_result) },
  };
}
