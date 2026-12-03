import { randomUUID } from 'node:crypto';
import type { StorageBackend } from './backend.js';
import type { StorageLayout } from './layout.js';
import { storageMigrationFingerprintMatches } from './migration.js';
import { pointsEqual, replayStoragePage } from './replication-coordinator.js';
import type { StorageReplicationPoint } from './replication.js';
import type { StorageEpochTransition, StorageReplicationLayout } from './storage-control-state.js';

export interface VerifiedStorageEpoch extends StorageEpochTransition {
  readonly epoch: string;
}

const finalCatchUpPages = 32;

async function synchronizeAtStartup(
  source: StorageBackend,
  target: StorageBackend,
  head: StorageReplicationPoint,
): Promise<boolean> {
  const receiver = target.replication;
  const previous = await receiver?.state();
  if (
    !receiver ||
    !previous ||
    previous.role !== 'follower' ||
    previous.point.epoch !== head.epoch ||
    previous.point.sequence > head.sequence ||
    !target.migration
  )
    return false;
  let point = previous.point;
  for (let page = 0; page < finalCatchUpPages && !pointsEqual(point, head); page++) {
    ({ point } = await replayStoragePage(
      source.replication!,
      point,
      (frame) => receiver.apply(frame),
      head,
    ));
  }
  return pointsEqual(point, head);
}

/** Run only after the prior Runtime drained and under the next Runtime's exclusive ownership. */
export async function verifyStorageEpoch(
  layout: StorageLayout,
  targetId: string,
  intent: StorageReplicationPoint,
  backends: ReadonlyMap<string, StorageBackend>,
): Promise<VerifiedStorageEpoch | undefined> {
  const source = backends.get(layout.primaryStorageId);
  const target = backends.get(targetId);
  if (!source?.replication || !source.migration || !target?.migration) return undefined;
  const before = await source.replication.state();
  if (
    before?.role !== 'primary' ||
    before.point.epoch !== layout.replication?.epoch ||
    before.point.epoch !== intent.epoch ||
    before.point.sequence < intent.sequence ||
    !layout.replication.targets.includes(targetId)
  )
    return undefined;

  try {
    if (!(await synchronizeAtStartup(source, target, before.point))) return undefined;
    const fingerprint = await source.migration.inspect();
    if (!storageMigrationFingerprintMatches(fingerprint, await target.migration.inspect()))
      return undefined;

    const verified = [layout.primaryStorageId, targetId];
    for (const id of layout.replication.targets) {
      if (
        id === targetId ||
        !layout.activeStorages.some(
          ({ id: candidate, type }) => candidate === id && type === 'standard',
        )
      )
        continue;
      const backend = backends.get(id);
      if (!backend?.migration) continue;
      try {
        if (
          (await synchronizeAtStartup(source, backend, before.point)) &&
          storageMigrationFingerprintMatches(fingerprint, await backend.migration.inspect())
        )
          verified.push(id);
      } catch {
        // An unavailable follower stays configured but cannot inherit the new epoch.
      }
    }
    const after = await source.replication.state();
    if (!after || after.role !== 'primary' || !pointsEqual(before.point, after.point))
      return undefined;
    const requiresBaseline = layout.activeStorages
      .filter(
        ({ id, type }) =>
          type === 'standard' && layout.replication!.targets.includes(id) && !verified.includes(id),
      )
      .map(({ id }) => id);
    return { epoch: randomUUID(), previous: before.point, verified, requiresBaseline };
  } catch {
    return undefined;
  }
}

export function publishedStorageEpoch(
  previousPrimaryId: string,
  targetId: string,
  layout: StorageReplicationLayout,
  next: VerifiedStorageEpoch,
): StorageReplicationLayout {
  return {
    epoch: next.epoch,
    targets: [...new Set([previousPrimaryId, ...layout.targets])].filter((id) => id !== targetId),
    transition: {
      previous: next.previous,
      verified: next.verified,
      ...(next.requiresBaseline?.length ? { requiresBaseline: next.requiresBaseline } : {}),
    },
  };
}

export async function activatePublishedStorageEpoch(
  layout: StorageLayout,
  backends: ReadonlyMap<string, StorageBackend>,
): Promise<void> {
  const config = layout.replication;
  if (!config) return;
  const primary = backends.get(layout.primaryStorageId)?.replication;
  if (!primary) throw new Error('storage_replication_primary_unavailable');
  const start = { epoch: config.epoch, sequence: 0 };
  const current = await primary.state();
  if (current?.point.epoch === start.epoch) {
    if (current.role !== 'primary') throw new Error('storage_replication_primary_role_mismatch');
  } else {
    const previous = config.transition?.previous;
    if (
      previous
        ? !current ||
          current.role !== 'follower' ||
          !pointsEqual(current.point, previous) ||
          !config.transition!.verified.includes(layout.primaryStorageId)
        : current !== null
    )
      throw new Error('storage_replication_primary_checkpoint_mismatch');
    await primary.activate({ role: 'primary', start, ...(previous ? { expected: previous } : {}) });
  }
  for (const id of config.transition?.verified ?? []) {
    if (layout.primaryStorageId === id || !config.targets.includes(id)) continue;
    const replica = backends.get(id)?.replication;
    if (!replica) continue;
    const previous = config.transition!.previous;
    try {
      const state = await replica.state();
      if (state && pointsEqual(state.point, previous))
        await replica.activate({ role: 'follower', start, expected: previous });
    } catch {
      // The coordinator exposes this destination as failed without interrupting the primary.
    }
  }
}
