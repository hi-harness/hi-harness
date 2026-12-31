import { isDeepStrictEqual } from 'node:util';

export const revision = 1;

export function grade(
  { requestId, first, restored, retries, accepted, final },
  { predicate, unitId },
) {
  const missing = { observed: null, reason: 'missing_crash_evidence' };
  if (!requestId || !first?.deliveryId || !first.batch?.events?.length) return missing;
  const original =
    first.target?.type === 'goal_session' &&
    first.target.id === unitId &&
    first.batch.batch_id === first.deliveryId &&
    first.batch.events.length === 1 &&
    first.batch.events[0]?.event?.request_id === requestId;
  if (predicate === 'frozen') {
    if (restored === undefined) return missing;
    return {
      observed: original && isDeepStrictEqual(first, restored),
      evidence: ['/requestId', '/first', '/restored'],
    };
  }
  if (predicate === 'resumed') {
    if (!Array.isArray(retries) || accepted === undefined || final === undefined) return missing;
    return {
      observed:
        original &&
        retries.length === 1 &&
        isDeepStrictEqual(first, retries[0]) &&
        isDeepStrictEqual(accepted, final) &&
        final?.status === 'accepted' &&
        final.receipt?.batch_id === first.deliveryId &&
        final.receipt?.status === 'duplicate',
      duplicates: Math.max(0, retries.length - 1),
      evidence: ['/requestId', '/first', '/retries', '/accepted', '/final'],
    };
  }
  return missing;
}
