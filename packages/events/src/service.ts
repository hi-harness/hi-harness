import { randomUUID } from 'node:crypto';
import { eventIdFromRequestId } from '@hh/contracts/event-id';
import {
  ApplicationError,
  backgroundPauseFor,
  DecisionInputSchema,
  EventSchema,
  EventSearchQuerySchema,
  type EventRecord,
  type DecidedEventsBatch,
  type DecisionEvaluation,
  type EventTarget,
  type RequestContext,
} from '@hh/contracts';
import type { StorageTransaction } from '@hh/storage';
import { createEventStore, type EventWriteTransaction } from '@hh/storage/ingestion-storage';
import { processDispatch } from './dispatch.js';
import type { EventService } from './api.js';
import type { EventDependencies } from './ports.js';
import { createEventDelivery, requeuePendingDeliveries } from './delivery.js';
import {
  assertCurrentEvent,
  inboxKey,
  eventQueueRecords,
  lastAdvancement,
  scopeKey,
  sourceConversationKey,
  targetKey,
  type IngressEntry,
} from './records.js';

export function createEventService(deps: EventDependencies): EventService {
  if (Boolean(deps.decision || deps.dispatchEvents) !== Boolean(deps.snapshot))
    throw new Error('event_decision_snapshot_required');
  if (
    deps.maxAgeSeconds !== undefined &&
    (!Number.isSafeInteger(deps.maxAgeSeconds) || deps.maxAgeSeconds <= 0)
  )
    throw new Error('event_max_age_must_be_positive_seconds');
  const running = new Map<string, Promise<void>>();
  const store = createEventStore(deps.storage);
  const delivery = createEventDelivery(deps, store);
  const service: EventService = {
    async search(context, query) {
      const parsed = EventSearchQuerySchema.safeParse(query);
      if (!parsed.success) throw new ApplicationError('invalid_request', 'Invalid event search');
      return store.read(context, async (tx) => {
        const page = await tx.searchEvents(parsed.data);
        return {
          ...page,
          items: page.items.map(({ value }) => {
            assertCurrentEvent(value);
            return value;
          }),
        };
      });
    },
    deliver: delivery.deliver,
    processDeliveries: delivery.process,
    deliveryConfigured: () => Boolean(deps.receiver),
    decisionConfigured: (context) =>
      context && deps.decisionEnabled ? deps.decisionEnabled(context) : Boolean(deps.decision),
    async ingest(context, value) {
      return (await service.ingestBatch(context, [value]))[0]!;
    },
    async ingestBatch(context, values, checkpoint) {
      const events = values.map((value) => EventSchema.parse(value));
      return store.persistBatch(context, events, checkpoint, deps.onPersist);
    },
    hasRequest: (context, requestId) =>
      store.read(context, async (tx) =>
        Boolean(await tx.events.get(eventIdFromRequestId(requestId))),
      ),
    get: (context, eventId) =>
      store.read(context, async (tx) => {
        const record = (await tx.events.get(eventId))?.value ?? null;
        if (!record) return null;
        assertCurrentEvent(record);
        const actions = record.evaluation?.decisions.filter((d) => d.tag === 'do') ?? [];
        if (
          actions.length < 2 ||
          !record.delivery ||
          record.delivery.status === 'accepted' ||
          (record.delivery.status === 'pending' &&
            record.delivery.reason === 'legacy_receipt_unconfirmed')
        )
          return record;
        const handoffs = [];
        for (const { target } of actions) {
          const inbox = await tx.inbox.get(inboxKey(target, eventId));
          const delivery = inbox
            ? undefined
            : (await tx.eventDeliveryPage({ limit: 1, target, eventId })).items[0];
          handoffs.push({
            target,
            state: inbox ? ('queued' as const) : (delivery?.state ?? ('accepted' as const)),
          });
        }
        return { ...record, handoffs };
      }),
    getBatch: (context, batchId) =>
      store.read(context, async (tx) => (await tx.batches.get(batchId))?.value ?? null),
    getRequest: (context, eventId, requestedBatchId) =>
      store.read(context, async (tx) => {
        const event = (await tx.events.get(eventId))?.value;
        if (!event) return null;
        assertCurrentEvent(event);
        const batchId = requestedBatchId ?? event.evaluation?.batchId;
        if (requestedBatchId) {
          const batch = (await tx.batches.get(requestedBatchId))?.value;
          if (
            !batch?.input?.events.some(
              ({ event: candidate }) => candidate.request_id === event.received.event.request_id,
            )
          )
            return null;
        }
        return batchId ? ((await tx.requests.get(batchId))?.value ?? null) : null;
      }),
    getDelivery: (context, deliveryId) =>
      store.read(context, async (tx) => (await tx.deliveries.get(deliveryId))?.value ?? null),
    list: (context, query) => {
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200)
        throw new ApplicationError('invalid_request', 'Invalid event page size');
      return store.read(context, async (tx) => {
        const page = await tx.searchEvents(query);
        return {
          ...page,
          items: page.items.map(({ value }) => {
            assertCurrentEvent(value);
            return value;
          }),
        };
      });
    },
    async evaluate(context, eventId) {
      if (!(await service.get(context, eventId))) throw new Error('event_not_found');
      // An explicit retry must not be swallowed by an already-running queue drain.
      while (running.has(scopeKey(context))) await running.get(scopeKey(context));
      await drain(context, eventId);
      return (await service.get(context, eventId))!;
    },
    processPending: (context, retryPending) => drain(context, undefined, retryPending),
    processBatch(context, settings, signal) {
      const key = scopeKey(context);
      const active = running.get(key);
      if (active) return active;
      const work = processDispatch(deps, store, context, settings, signal, applyResult).finally(
        () => running.delete(key),
      );
      running.set(key, work);
      return work;
    },
  };

  function drain(
    context: RequestContext,
    explicitId?: string,
    retryPending = false,
  ): Promise<void> {
    if (!deps.decision) return Promise.resolve();
    const key = scopeKey(context);
    const active = running.get(key);
    if (active) return active;
    const work = consume(context, explicitId, retryPending).finally(() => running.delete(key));
    running.set(key, work);
    return work;
  }

  async function consume(context: RequestContext, explicitId?: string, retryPending = false) {
    const attempted = new Set<string>();
    while (true) {
      if (deps.decisionEnabled && !(await deps.decisionEnabled(context))) return;
      if (backgroundPauseFor(await deps.canStartBackground?.(context))) return;
      const entries = await store.write(context, async (tx, shared) => {
        const policy = await deps.processing?.(shared, context);
        if (policy && policy.mode !== 'dedicated') return [];
        const queue = await eventQueueRecords(tx);
        const candidates = [];
        for (const row of queue) {
          const event = await tx.events.get(row.id);
          if (!event) throw new Error('event_not_found');
          assertCurrentEvent(event.value);
          const evaluation = event.value.evaluation;
          // Earlier versions retained oversize failures. Retire them before considering
          // fresh work so upgrades do not spend another model call on the same input.
          if (evaluation?.status === 'pending' && evaluation.reason === 'input_too_large') {
            await tx.events.put({
              id: row.id,
              expectedRevision: event.revision,
              value: {
                ...event.value,
                evaluation: { ...evaluation, status: 'discarded', reason: 'input_too_large' },
              },
            });
            await tx.queue.delete(row.id);
            continue;
          }
          if (
            deps.maxAgeSeconds !== undefined &&
            Date.parse(event.value.received.event.timestamp) <
              Date.now() - deps.maxAgeSeconds * 1000
          ) {
            await tx.events.put({
              id: row.id,
              expectedRevision: event.revision,
              value: { ...event.value, expiredAt: new Date().toISOString() },
            });
            await tx.queue.delete(row.id);
            continue;
          }
          if (!attempted.has(row.id) && (!explicitId || row.id === explicitId))
            candidates.push({ row, record: event.value });
        }
        // Fresh arrivals or an explicit request retry failures once; idle ticks do not.
        if (
          !retryPending &&
          !explicitId &&
          !candidates.some(({ row }) => row.value.state === 'new')
        )
          return [];
        if (candidates.length) await requeuePendingDeliveries(tx);
        return candidates.sort(
          (a, b) =>
            a.record.received.receive_timestamp.localeCompare(
              b.record.received.receive_timestamp,
            ) || a.row.id.localeCompare(b.row.id),
        );
      });
      if (!entries.length) return;
      for (const { row, record } of entries) {
        if (deps.decisionEnabled && !(await deps.decisionEnabled(context))) return;
        if (backgroundPauseFor(await deps.canStartBackground?.(context))) return;
        attempted.add(row.id);
        await judge(context, row.value, record, row.revision);
      }
      if (explicitId) return;
    }
  }

  async function judge(
    context: RequestContext,
    queued: IngressEntry,
    record: EventRecord,
    revision: number,
  ) {
    const policy =
      deps.processing &&
      (await store.read(context, (_tx, shared) => deps.processing!(shared, context)));
    if (policy && policy.mode !== 'dedicated') return;
    const snapshot = await deps.snapshot!(context, record.received);
    const { memory_profile: suppliedMemoryProfile, ...routingSnapshot } = snapshot;
    const frozen = queued.memoryOnly
      ? await store.read(context, (tx) => tx.batches.get(record.evaluation!.batchId))
      : undefined;
    if (queued.memoryOnly && (!frozen?.value.input || !frozen.value.result))
      throw new Error('memory_routing_batch_missing');
    const outstanding =
      queued.targets ??
      (record.received.event.target
        ? [record.received.event.target]
        : snapshot.routing_rules.map(({ target }) => target));
    const allowed = new Set(outstanding.map(targetKey));
    const rules = queued.memoryOnly
      ? frozen!.value.input!.routing_rules
      : snapshot.routing_rules.filter(({ target }) => allowed.has(targetKey(target)));
    if (!rules.length) {
      await store.write(context, async (tx) => {
        const row = await tx.queue.get(record.eventId);
        if (row?.revision === revision)
          await tx.queue.put({
            id: row.id,
            expectedRevision: row.revision,
            value: { ...row.value, state: 'pending' },
          });
      });
      return;
    }
    const last = await store.read(context, (tx) => lastAdvancement(tx, record));
    let input = DecisionInputSchema.parse({
      ...(queued.memoryOnly ? frozen!.value.input! : routingSnapshot),
      routing_rules: rules,
      batch_id: randomUUID(),
      events: [record.received],
      ...(last ? { last_advancement: last } : {}),
    });
    const recordRequest = async (body: string) => {
      await store.write(context, async (tx) => {
        const existing = await tx.requests.get(input.batch_id);
        await tx.requests.put({
          id: input.batch_id,
          expectedRevision: existing?.revision ?? null,
          value: existing
            ? {
                body: existing.value.body,
                additionalBodies: [...(existing.value.additionalBodies ?? []), body],
              }
            : { body },
        });
      });
    };
    const memoryEnabled = Boolean(deps.memoryProfile) || suppliedMemoryProfile !== undefined;
    const previousActionable = record.evaluation?.decisions.some(
      ({ tag }) => tag === 'do' || tag === 'wait',
    );
    const loadMemoryProfile = async () => {
      if (!deps.memoryProfile) return suppliedMemoryProfile;
      try {
        return await deps.memoryProfile(context, record.received, true);
      } catch {
        // Routing can proceed. If all targets decline, the isolated memory phase can retry.
        return undefined;
      }
    };
    let evaluation = queued.memoryOnly
      ? { status: 'decided' as const, batch: frozen!.value.result! }
      : await deps.decision!.decide(
          input,
          context,
          recordRequest,
          memoryEnabled && !previousActionable ? loadMemoryProfile : undefined,
        );
    let result = evaluation.status === 'decided' ? evaluation.batch : null;
    let memoryFailed = false;
    if (
      result &&
      memoryEnabled &&
      !result.memory_decisions?.length &&
      !previousActionable &&
      !result.events.some(
        ({ decision_result }) => decision_result.tag === 'do' || decision_result.tag === 'wait',
      )
    ) {
      try {
        const profile = deps.memoryProfile
          ? await deps.memoryProfile(context, record.received)
          : suppliedMemoryProfile;
        if (profile !== undefined) {
          input = DecisionInputSchema.parse({ ...input, memory_profile: profile });
          const memory = await deps.decision!.decideMemory(input, context, recordRequest);
          if (memory.status === 'decided') {
            result = {
              ...result,
              ...(memory.batch.memory_decisions
                ? { memory_decisions: memory.batch.memory_decisions }
                : {}),
            };
            evaluation = { status: 'decided', batch: result };
          } else {
            evaluation = memory;
            memoryFailed = true;
          }
        }
      } catch {
        evaluation = { status: 'pending', input, reason: 'provider_error' };
        memoryFailed = true;
      }
    }
    // The model still uses the original record label; rename only after routing is frozen.
    if (result && memoryEnabled && evaluation.status === 'decided') {
      result = {
        ...result,
        events: result.events.map((entry) => ({
          ...entry,
          decision_result: {
            ...entry.decision_result,
            tag:
              entry.decision_result.tag === 'record'
                ? ('trash' as const)
                : entry.decision_result.tag,
          },
        })),
      };
      evaluation = { status: 'decided', batch: result };
    }
    await store.write(context, async (tx, shared) => {
      const latest = await deps.processing?.(shared, context);
      if (latest && (latest.mode !== 'dedicated' || latest.revision !== policy?.revision)) return;
      if ((await tx.queue.get(record.eventId))?.revision !== revision) return;
      await tx.batches.put({
        id: input.batch_id,
        expectedRevision: null,
        value: { input, result, evaluatedAt: new Date().toISOString() },
      });
      await applyResult(
        tx,
        shared,
        record,
        input.batch_id,
        result,
        evaluation,
        outstanding,
        memoryFailed,
      );
    });
  }

  async function applyResult(
    tx: EventWriteTransaction,
    shared: StorageTransaction,
    record: EventRecord,
    batchId: string,
    result: DecidedEventsBatch | null,
    evaluation: DecisionEvaluation,
    outstanding: EventTarget[],
    memoryFailed: boolean,
    groups?: Map<string, number>,
  ) {
    const current = await tx.events.get(record.eventId);
    const row = await tx.queue.get(record.eventId);
    if (!current || !row) throw new Error('event_not_found');
    const decisions = new Map(
      current.value.evaluation?.decisions.map((entry) => [targetKey(entry.target), entry]) ?? [],
    );
    for (const entry of result?.events ?? [])
      decisions.set(targetKey(entry.decision_result.target), entry.decision_result);
    const remaining = outstanding.filter((target) => !decisions.has(targetKey(target)));
    const eventEvaluation: EventRecord['evaluation'] =
      evaluation.status === 'pending'
        ? {
            ...(evaluation.reason === 'input_too_large'
              ? ({ status: 'discarded', reason: 'input_too_large' } as const)
              : ({ status: 'pending', reason: evaluation.reason } as const)),
            batchId,
            decisions: [...decisions.values()],
            ...(evaluation.http_status !== undefined
              ? { http_status: evaluation.http_status }
              : {}),
          }
        : { status: 'decided', batchId, decisions: [...decisions.values()] };
    const actionable =
      result?.events.filter(
        ({ decision_result }) => decision_result.tag === 'do' || decision_result.tag === 'wait',
      ) ?? [];
    const now = new Date().toISOString();
    for (const {
      decision_result: { target, tag },
    } of actionable) {
      if (tag !== 'do' && tag !== 'wait') continue;
      await tx.inbox.put({
        id: inboxKey(target, record.eventId),
        expectedRevision: null,
        value: {
          eventId: record.eventId,
          target,
          tag,
          enqueuedAt: now,
          ...(groups?.has(target.id) ? { group: { batchId, index: groups.get(target.id)! } } : {}),
        },
      });
    }
    const memoryTag = result?.memory_decisions?.find(
      (entry) => entry.request_id === record.received.event.request_id,
    )?.tag;
    const updated: EventRecord = {
      ...current.value,
      evaluation: eventEvaluation,
      ...(memoryTag ? { memoryDecision: { tag: memoryTag, batchId: batchId } } : {}),
      ...(actionable.length ? { delivery: { status: 'queued' } as const } : {}),
    };
    await tx.events.put({
      id: record.eventId,
      expectedRevision: current.revision,
      value: updated,
    });
    if (evaluation.status === 'decided') await deps.onDecided?.(shared, updated);
    if (memoryFailed && eventEvaluation.status !== 'discarded')
      await tx.queue.put({
        id: row.id,
        expectedRevision: row.revision,
        value: { eventId: row.id, state: 'pending', memoryOnly: true },
      });
    else if (eventEvaluation.status === 'discarded' || !remaining.length)
      await tx.queue.delete(row.id);
    else
      await tx.queue.put({
        id: row.id,
        expectedRevision: row.revision,
        value: { eventId: row.id, state: 'pending', targets: remaining },
      });
    const advanced = result?.events.some(({ decision_result }) => decision_result.tag === 'do');
    const sourceKey = sourceConversationKey(record.received.event);
    if (sourceKey && advanced) {
      const targets = [...decisions.values()]
        .filter(({ tag }) => tag === 'do')
        .map(({ target }) => target);
      const previous = await tx.sourceProgress.get(sourceKey);
      await tx.sourceProgress.put({
        id: sourceKey,
        expectedRevision: previous?.revision ?? null,
        value: { eventId: record.eventId, targets, decidedAt: now },
      });
    }
  }
  return service;
}
