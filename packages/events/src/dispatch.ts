import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import {
  ApplicationError,
  backgroundPauseFor,
  EventDispatchSchema,
  type DecidedEventsBatch,
  type DecisionEvaluation,
  type DecisionInput,
  type EventProcessingSettings,
  type EventRecord,
  type EventTarget,
  type RequestContext,
} from '@hh/contracts';
import { compileEventDispatch } from '@hh/context';
import type { StorageTransaction } from '@hh/storage';
import type { EventBatch } from './api.js';
import type { EventDependencies } from './ports.js';
import { requeuePendingDeliveries } from './delivery.js';
import { MAX_BYTES, MAX_EVENTS } from './inbox.js';
import { lastAdvancement, listRecords, targetKey, type IngressEntry } from './records.js';

const leaseMs = 10 * 60_000;
const arrival = (record: EventRecord) => ({
  receivedAt: record.received.receive_timestamp,
  occurredAt: record.received.event.timestamp,
});
const invalid = (message: string) => new ApplicationError('invalid_request', message);

export async function processDispatch(
  deps: EventDependencies,
  context: RequestContext,
  settings: EventProcessingSettings,
  shutdown: AbortSignal,
  apply: (
    tx: StorageTransaction,
    record: EventRecord,
    batchId: string,
    result: DecidedEventsBatch,
    evaluation: DecisionEvaluation,
    outstanding: EventTarget[],
    memoryFailed: boolean,
    groups: Map<string, number>,
  ) => Promise<void>,
) {
  if (
    !deps.dispatchEvents ||
    !deps.snapshot ||
    !deps.processing ||
    backgroundPauseFor(await deps.canStartBackground?.(context))
  )
    return;
  const attemptId = randomUUID();
  const current = async (tx: StorageTransaction) => {
    const policy = await deps.processing!(tx, context);
    return policy.mode === 'main' && policy.revision === settings.revision;
  };
  const hasLiveClaim = ({ value: { claim } }: { value: IngressEntry }) =>
    claim && claim.expiresAt > Date.now() && claim.revision === settings.revision;
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(leaseMs)]);
  const waiting = await deps.storage.transaction(context, async (tx) => {
    if (!(await current(tx))) return;
    const queue = await listRecords<IngressEntry>(tx, 'event_queue');
    if (queue.some(hasLiveClaim)) return;
    const cutoff = Date.now() - (settings.intervalMinutes + 10) * 60_000;
    const pending = [];
    for (const row of queue) {
      const timing = await tx.getItem('events', row.id, arrival, 'dispatch-arrival');
      if (!timing) throw new Error('event_not_found');
      if (Date.parse(timing.value.occurredAt) < cutoff) {
        const event = (await tx.get<EventRecord>('events', row.id))!;
        await tx.put('events', {
          id: row.id,
          expectedRevision: event.revision,
          value: { ...event.value, expiredAt: new Date().toISOString() },
        });
        await tx.delete('event_queue', row.id);
      } else if (!row.value.memoryOnly) {
        pending.push({ id: row.id, receivedAt: timing.value.receivedAt });
      }
    }
    pending.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id));
    if (!pending.length) return;
    const first = await tx.get<EventRecord>('events', pending[0]!.id);
    return { pending, first: first!.value.received };
  });
  if (!waiting) return;
  const snapshot = await deps.snapshot(context, waiting.first);
  // Each route is a subset of this claim. Budget the serialized Delivery.batch, including
  // the largest candidate target, so a summary never needs to be split from its originals.
  if (!snapshot.routing_rules.length) return;
  const decisionBytes = Math.max(
    ...snapshot.routing_rules.map(({ target }) =>
      Buffer.byteLength(`,"decision_result":${JSON.stringify({ target, tag: 'do' })}`),
    ),
  );
  const claimed = await deps.storage.transaction(context, async (tx) => {
    if (!(await current(tx))) return [];
    const queue = await listRecords<IngressEntry>(tx, 'event_queue');
    const now = Date.now();
    if (queue.some(hasLiveClaim)) return [];
    const byId = new Map(queue.map((row) => [row.id, row]));
    const records = [];
    let bytes = Buffer.byteLength(JSON.stringify({ batch_id: attemptId, events: [] }));
    for (const { id } of waiting.pending) {
      const row = byId.get(id);
      if (!row || row.value.memoryOnly) continue;
      const event = await tx.get<EventRecord>('events', id);
      if (!event) throw new Error('event_not_found');
      const record = event.value;
      const pinned = record.received.event.target;
      const allowed = row.value.targets ?? (pinned ? [pinned] : undefined);
      const available = snapshot.routing_rules.filter(
        ({ target }) => !allowed || allowed.some((t) => targetKey(t) === targetKey(target)),
      );
      if (!available.length) continue;
      bytes +=
        Buffer.byteLength(JSON.stringify(record.received)) +
        decisionBytes +
        (records.length ? 1 : 0);
      if (records.length && bytes > MAX_BYTES) break;
      await tx.put('event_queue', {
        id,
        expectedRevision: row.revision,
        value: {
          ...row.value,
          claim: { id: attemptId, revision: settings.revision, expiresAt: now + leaseMs },
        },
      });
      records.push({ record, available, last: await lastAdvancement(tx, record) });
      if (records.length === MAX_EVENTS || bytes >= MAX_BYTES) break;
    }
    if (records.length) await requeuePendingDeliveries(tx);
    return records;
  });
  if (!claimed.length) return;
  let committed = false;
  let evidence: EventBatch | undefined;
  try {
    const materials = [];
    const candidates = new Map<string, EventTarget[]>();
    const rules = new Map<string, DecisionInput['routing_rules'][number]>();
    for (const { record, available, last } of claimed) {
      for (const rule of available) rules.set(targetKey(rule.target), rule);
      candidates.set(
        record.eventId,
        available.map((rule) => rule.target),
      );
      materials.push({
        eventId: record.eventId,
        targets: available.map((rule) => rule.target.id),
        ...(last ? { last_advancement: last } : {}),
      });
    }
    const input: DecisionInput = {
      subscriptions: snapshot.subscriptions,
      user_profile: snapshot.user_profile,
      batch_id: attemptId,
      events: claimed.map(({ record }) => record.received),
      routing_rules: [...rules.values()],
    };
    const instruction = await compileEventDispatch(input, materials);
    evidence = { input, result: null, evaluatedAt: new Date().toISOString() };
    await deps.storage.transaction(context, async (tx) => {
      await tx.put('event_requests', {
        id: attemptId,
        expectedRevision: null,
        value: { body: instruction },
      });
    });
    await deps.dispatchEvents(context, {
      attemptId,
      instruction,
      signal,
      async submit(value) {
        const dispatch = EventDispatchSchema.parse(value);
        await deps.storage.transaction(context, async (tx) => {
          const previous = (await tx.get<EventBatch>('event_batches', attemptId))?.value.dispatch;
          if (previous) {
            if (!isDeepStrictEqual(previous, dispatch))
              throw new ApplicationError('conflict', 'Different routes already committed');
            return;
          }
          signal.throwIfAborted();
          if (!(await current(tx)))
            throw new ApplicationError('conflict', 'Event processing mode changed');
          const none = new Set(dispatch.noAction);
          if (none.size !== dispatch.noAction.length || [...none].some((id) => !candidates.has(id)))
            throw invalid('Invalid noAction event');
          const groups = new Map<string, Map<string, number>>();
          dispatch.routes.forEach((route, index) => {
            for (const id of route.eventIds) {
              if (!candidates.get(id)?.some((t) => t.id === route.target) || none.has(id))
                throw invalid('Invalid event or target');
              const map = groups.get(id) ?? new Map<string, number>();
              if (map.has(route.target)) throw invalid('Duplicate event for target');
              map.set(route.target, index);
              groups.set(id, map);
            }
          });
          const result: DecidedEventsBatch = { batch_id: attemptId, events: [] };
          for (const { record } of claimed) {
            const targets = candidates.get(record.eventId);
            if (!targets) continue;
            const row = await tx.get<IngressEntry>('event_queue', record.eventId);
            if (row?.value.claim?.id !== attemptId || row.value.claim.expiresAt <= Date.now())
              throw new ApplicationError('conflict', 'Event claim expired');
            const routes = groups.get(record.eventId);
            if (!routes && !none.has(record.eventId)) throw invalid('Missing event disposition');
            const events = targets.map((target) => ({
              ...record.received,
              decision_result: {
                target,
                tag: routes?.has(target.id) ? ('do' as const) : ('record' as const),
              },
            }));
            const local = { batch_id: attemptId, events };
            await apply(
              tx,
              record,
              attemptId,
              local,
              { status: 'decided', batch: local },
              targets,
              false,
              routes ?? new Map(),
            );
            result.events.push(...events);
          }
          await tx.put<EventBatch>('event_batches', {
            id: attemptId,
            expectedRevision: null,
            value: { input, result, dispatch, evaluatedAt: new Date().toISOString() },
          });
        });
        committed = true;
      },
    });
    if (!committed) throw new Error('event_dispatch_not_submitted');
  } catch (error) {
    if (!committed) {
      if (evidence && !shutdown.aborted) {
        const failed = evidence;
        await deps.storage.transaction(context, async (tx) => {
          if (!(await current(tx))) return;
          const records = [];
          for (const { record } of claimed) {
            const row = await tx.get<IngressEntry>('event_queue', record.eventId);
            if (row?.value.claim?.id === attemptId) records.push(record);
          }
          if (!records.length) return;
          await tx.put('event_batches', { id: attemptId, expectedRevision: null, value: failed });
          for (const record of records) {
            const original = await tx.get<EventRecord>('events', record.eventId);
            if (!original) throw new Error('event_not_found');
            await tx.put<EventRecord>('events', {
              id: record.eventId,
              expectedRevision: original.revision,
              value: {
                ...original.value,
                evaluation: {
                  status: 'pending',
                  batchId: attemptId,
                  reason: 'provider_error',
                  decisions: original.value.evaluation?.decisions ?? [],
                },
              },
            });
          }
        });
      }
      throw error;
    }
  } finally {
    await deps.storage.transaction(context, async (tx) => {
      for (const { record } of claimed) {
        const row = await tx.get<IngressEntry>('event_queue', record.eventId);
        if (row?.value.claim?.id !== attemptId) continue;
        const { claim: _claim, ...value } = row.value;
        await tx.put('event_queue', { id: row.id, expectedRevision: row.revision, value });
      }
    });
  }
}
