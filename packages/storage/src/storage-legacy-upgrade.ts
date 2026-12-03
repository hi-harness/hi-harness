import type { StorageBackend, StorageOpenContext } from './backend.js';
import type { StorageLayout, StoragePublicationQueue } from './layout.js';
import { storageMigrationIdentityMatches, type StorageMigrationIdentity } from './migration.js';
import { expectedStorageIdentity } from './publication.js';
import { pointsEqual } from './replication-coordinator.js';
import type { StorageReplicationPoint, StorageReplicationState } from './replication.js';
import { isStorageOperationName, readReplicationPoint } from './storage-control-state.js';

interface Member {
  readonly id: string;
  readonly identity: StorageMigrationIdentity & { readonly fileKey: string };
}

export interface StorageLegacyUpgrade {
  readonly point: StorageReplicationPoint;
  readonly members: readonly Member[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readStorageLegacyUpgrade(value: unknown): StorageLegacyUpgrade {
  if (!isRecord(value) || !Array.isArray(value.members) || !value.members.length)
    throw new Error('Invalid legacy storage upgrade');
  const members = value.members.map((member: unknown) => {
    if (!isRecord(member) || !isStorageOperationName(member.id) || !isRecord(member.identity))
      throw new Error('Invalid legacy storage upgrade member');
    const { location, fileKey } = member.identity;
    if (
      typeof location !== 'string' ||
      !location ||
      location.length > 4096 ||
      typeof fileKey !== 'string' ||
      !fileKey ||
      fileKey.length > 4096
    )
      throw new Error('Invalid legacy storage upgrade identity');
    return { id: member.id, identity: { location, fileKey } };
  });
  if (new Set(members.map(({ id }) => id)).size !== members.length)
    throw new Error('Duplicate legacy storage upgrade member');
  return { point: readReplicationPoint(value.point), members };
}

function expectedState(layout: StorageLayout, id: string, point: StorageReplicationPoint) {
  return { role: id === layout.primaryStorageId ? 'primary' : 'follower', point } as const;
}

function matchingState(
  state: StorageReplicationState | null,
  expected: Pick<StorageReplicationState, 'role' | 'point'>,
): boolean {
  return !!state && state.role === expected.role && pointsEqual(state.point, expected.point);
}

async function verifyLegacyStorage(
  layout: StorageLayout,
  backends: ReadonlyMap<string, StorageBackend>,
): Promise<StorageLegacyUpgrade | undefined> {
  const replication = layout.replication;
  if (
    !replication ||
    layout.pendingPublication ||
    layout.storageCreations?.some(({ state }) => state === 'pending' || state === 'running') ||
    replication.targets.some(
      (target) =>
        !layout.activeStorages.some(({ id, type }) => id === target && type === 'standard'),
    )
  )
    return undefined;

  const observed: {
    id: string;
    identity: StorageMigrationIdentity;
    state: StorageReplicationState | null | undefined;
  }[] = [];
  let available = true;
  // Leave the primary's legacy journal available until all verified followers are converted.
  for (const id of [...replication.targets, layout.primaryStorageId]) {
    const backend = backends.get(id);
    if (!backend?.synchronousWrites || !backend.replication?.deactivate) available = false;
    const identity = await backend?.migration?.identify().catch(() => undefined);
    if (identity) {
      observed.push({
        id,
        identity,
        state: await backend?.replication?.state().catch(() => undefined),
      });
    } else {
      available = false;
    }
  }

  const seeds = replication.seeds ?? {};
  const members: Member[] = [];
  for (const { id, identity } of observed) {
    const primary = id === layout.primaryStorageId;
    const evidence = [
      expectedStorageIdentity(layout, id),
      layout.managedInstances?.[id]?.identity,
      ...(primary
        ? Object.values(seeds).map((seed) => seed.sourceIdentity)
        : [seeds[id]?.targetIdentity]),
    ];
    // A copied file may carry the same epoch and head. Reject any conflicting persisted identity
    // before falling back to legacy delivery or changing its journal.
    if (
      evidence.some(
        (expected) =>
          expected &&
          (expected.location !== identity.location ||
            (expected.fileKey && !storageMigrationIdentityMatches(expected, identity))),
      )
    )
      throw new Error('storage_legacy_upgrade_member_changed');
    if (
      !identity.fileKey ||
      ((!primary || replication.targets.length) && !evidence.some((entry) => entry?.fileKey))
    )
      continue;
    members.push({ id, identity: { ...identity, fileKey: identity.fileKey } });
  }
  // Leave an unavailable or unverifiable legacy topology with its original coordinator.
  if (!available || members.length !== observed.length) return undefined;
  const head = observed.find(({ id }) => id === layout.primaryStorageId)?.state;
  if (head?.role !== 'primary' || head.point.epoch !== replication.epoch) return undefined;
  if (Object.values(seeds).some(({ point }) => point.sequence > head.point.sequence))
    return undefined;
  if (
    observed.some(
      ({ id, state }) => !matchingState(state ?? null, expectedState(layout, id, head.point)),
    )
  )
    return undefined;
  return { point: head.point, members };
}

/** Run before opening business traffic and only under exclusive startup ownership. */
export async function upgradeLegacyStorage(
  layout: StorageLayout,
  backends: ReadonlyMap<string, StorageBackend>,
  update: StoragePublicationQueue,
  report: StorageOpenContext['reportStartupMigration'],
  assertCurrent?: () => void,
): Promise<StorageLayout> {
  let published = layout;
  let transition = published.legacyUpgrade;
  async function replace(next: Omit<StorageLayout, 'configRevision'>): Promise<StorageLayout> {
    const revision = published.configRevision;
    return update(async (current) => {
      if (current?.configRevision !== revision) throw new Error('storage_config_revision_conflict');
      const updated = { ...next, configRevision: revision + 1 };
      return {
        value: updated,
        next: updated,
        ...(assertCurrent && { beforeReplace: assertCurrent }),
      };
    });
  }

  if (!transition) {
    transition = await verifyLegacyStorage(layout, backends);
    if (!transition) return layout;
    await report?.({ phase: 'schema' });
    const { replication: _, ...rest } = layout;
    // Record identities and the old head before the first destructive metadata change.
    published = await replace({
      ...rest,
      synchronousStorageIds: [
        ...new Set([
          ...(layout.synchronousStorageIds ?? []),
          ...transition.members.map(({ id }) => id),
        ]),
      ],
      legacyUpgrade: transition,
    });
  } else {
    await report?.({ phase: 'schema' });
  }

  const work = [];
  for (const { id, identity } of transition.members) {
    const backend = backends.get(id);
    if (!backend?.synchronousWrites || !backend.migration || !backend.replication?.deactivate)
      throw new Error('storage_legacy_upgrade_member_unavailable');
    const expected = expectedState(published, id, transition.point);
    const state = await backend.replication.state();
    if (
      !storageMigrationIdentityMatches(identity, await backend.migration.identify()) ||
      (state && !matchingState(state, expected))
    )
      throw new Error('storage_legacy_upgrade_member_changed');
    work.push({ backend: backend.replication, expected });
  }
  // Check every member before changing any database. An already converted member has no old state.
  for (const [index, { backend, expected }] of work.entries()) {
    assertCurrent?.();
    await backend.deactivate!(expected);
    await report?.({ phase: 'schema', completed: index + 1, total: work.length });
  }
  const { legacyUpgrade: _, ...upgraded } = published;
  return replace({
    ...upgraded,
    synchronousStorageIdentities: {
      ...upgraded.synchronousStorageIdentities,
      ...Object.fromEntries(transition.members.map(({ id, identity }) => [id, identity])),
    },
  });
}
