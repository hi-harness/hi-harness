import {
  createEventService,
  createEventDecisionService,
} from '../../packages/events/dist/index.js';

// Upstream actions are fixtures. Target inboxes and delivery use the public Event service.
export async function execute(
  { storage, snapshot, context, mergeWindowMs },
  { event, actions },
  { capture },
) {
  if (mergeWindowMs !== 0) throw Error('This adapter requires immediate flush');
  const deliveries = [];
  const service = createEventService({
    storage,
    snapshot: async () => snapshot,
    mergeWindowMs: async () => mergeWindowMs,
    decision: createEventDecisionService({
      evaluate: async ({ questions }) =>
        Object.fromEntries(questions.map(({ id, target }) => [id, actions[target.id]])),
    }),
    receiver: {
      async accept(_, delivery) {
        deliveries.push({
          id: delivery.deliveryId,
          target: delivery.target.id,
          requests: delivery.batch.events.map((e) => e.event.request_id),
        });
        return { batch_id: delivery.deliveryId, status: 'accepted' };
      },
    },
  });
  const receipt = await service.ingest(context, event);
  capture({ receipt });
  await service.processPending(context);
  const { evaluation } = await service.get(context, receipt.eventId);
  await service.processDeliveries(context);
  return {
    observation: {
      receipt,
      evaluation,
      deliveries,
      requestId: event.request_id,
      complete: receipt.status === 'persisted' && evaluation.status === 'decided',
    },
    usage: { operations: [], complete: true },
  };
}
