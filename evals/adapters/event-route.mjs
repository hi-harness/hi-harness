import { createEventService, createEventDecisionService } from '@hi-harness/events';

// Upstream actions are fixtures. Target inboxes and delivery use the public Event service.
export async function execute(
  { storage, snapshot, context, mergeWindowMs },
  { event, actions },
  { capture, trace },
) {
  if (mergeWindowMs !== 0) throw Error('This adapter requires immediate flush');
  const deliveries = [];
  let checkpoint;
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
        const requests = delivery.batch.events.map((e) => e.event.request_id);
        for (const requestId of requests)
          trace('receiver.accepted', {
            stage: 'event-delivery',
            source: 'local-receiver',
            deliveryId: delivery.deliveryId,
            target: delivery.target.id,
            requestId,
          });
        deliveries.push({
          id: delivery.deliveryId,
          target: delivery.target.id,
          requests,
        });
        // A confirmed local acceptance remains observable even if a later delivery hangs.
        checkpoint?.();
        return { batch_id: delivery.deliveryId, status: 'accepted' };
      },
    },
  });
  const receipt = await service.ingest(context, event);
  const correlation = { eventId: receipt.eventId, requestId: event.request_id };
  trace('event.ingested', { ...correlation, status: receipt.status });
  capture({ receipt });
  await service.processPending(context);
  const { evaluation } = await service.get(context, receipt.eventId);
  for (const { target, tag } of evaluation.decisions ?? [])
    trace('route.decision', {
      ...correlation,
      batchId: evaluation.batchId,
      stage: 'event-route',
      target: target.id,
      action: tag,
      source: 'fixed-actions',
    });
  const routed = receipt.status === 'persisted' && evaluation.status === 'decided';
  const snapshotOf = (delivered) => ({
    receipt,
    evaluation,
    deliveries: [...deliveries],
    observedUnits: {
      'event-delivery': deliveries
        .filter((d) => d.requests.includes(event.request_id))
        .map((d) => d.target),
    },
    requestId: event.request_id,
    complete: routed && delivered,
    completeByStage: { 'event-route': routed, 'event-delivery': routed && delivered },
  });
  checkpoint = () => capture(snapshotOf(false));
  checkpoint();
  await service.processDeliveries(context);
  trace('delivery.observed', {
    ...correlation,
    stage: 'event-delivery',
    source: 'local-receiver',
    count: deliveries.length,
  });
  return {
    observation: snapshotOf(true),
    usage: { operations: [], complete: true },
  };
}
