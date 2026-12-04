import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readPrivateBytesFile, updatePrivateBytesFile, writePrivateTextFile } from '@hh/fs';
import {
  storageFormatKey,
  storageInstanceSerial,
  type StorageConnectionConfig,
  type StorageFormatKey,
} from './backend.js';
import {
  completesStorageCleanup,
  readStorageCleanupRecord,
  type StorageCleanupRecord,
} from './cleanup.js';
import {
  finishStoragePublication,
  largestRejectedPublication,
  readPendingStoragePublication,
  readStoragePublicationRecord,
  type PendingStoragePublication,
  type PublicationResult,
  type StoragePublicationRecord,
} from './publication.js';
import {
  isMigrationRetirement,
  readRetiredStorage,
  retirementScheduleAfterPrimaryChange,
  readScheduledStorageRetirement,
  type RetiredStorageRecord,
  type ScheduledStorageRetirement,
} from './retirement.js';
import {
  readManagedStorageInstances,
  readStorageControlCommands,
  readStorageReplicationLayout,
  readSynchronousStorageIdentities,
  type StorageControlCommandRecord,
  type StorageManagedInstance,
  type StorageReplicationLayout,
} from './storage-control-state.js';
import type { StorageMigrationIdentity } from './migration.js';
import type { VerifiedStorageEpoch } from './storage-epoch.js';
import {
  completesStorageSourceReplacement,
  readStorageCreation,
  storageCreationOutcomes,
  storageCreationReservedBytes,
  type StorageCreationRecord,
} from './storage-creation.js';
import { readStorageLegacyUpgrade, type StorageLegacyUpgrade } from './storage-legacy-upgrade.js';
import {
  completesEmptyStorageStartup,
  readEmptyStorageStartup,
  type EmptyStorageStartup,
} from './storage-startup-empty.js';

export { storageFormatKey } from './backend.js';

const maxLayoutBytes = 1024 * 1024;

export interface StorageInstanceConfiguration extends StorageFormatKey {
  readonly id: string;
  readonly formatComment: string;
  readonly config: StorageConnectionConfig;
}

export interface StorageLayout {
  readonly configRevision: number;
  readonly primaryStorageId: string;
  readonly activeStorages: readonly StorageInstanceConfiguration[];
  readonly pendingPublication?: PendingStoragePublication;
  readonly publications?: readonly StoragePublicationRecord[];
  readonly managedInstances?: Readonly<Record<string, StorageManagedInstance>>;
  readonly storageCommands?: readonly StorageControlCommandRecord[];
  readonly replication?: StorageReplicationLayout;
  readonly retiredStorages?: readonly RetiredStorageRecord[];
  readonly scheduledRetirements?: readonly ScheduledStorageRetirement[];
  readonly cleanupOperations?: readonly StorageCleanupRecord[];
  readonly storageCreations?: readonly StorageCreationRecord[];
  readonly emptyStartup?: EmptyStorageStartup;
  readonly synchronousStorageIds?: readonly string[];
  readonly synchronousStorageIdentities?: Readonly<
    Record<string, StorageMigrationIdentity & { readonly fileKey: string }>
  >;
  readonly legacyUpgrade?: StorageLegacyUpgrade;
}

export function nextStorageInstanceId(key: StorageFormatKey, existingIds: Iterable<string>) {
  const prefix = storageFormatKey(key) + '-';
  let serial = 0;
  for (const id of existingIds) {
    const suffix = storageInstanceSerial(key, id);
    if (suffix) serial = Math.max(serial, Number(suffix));
  }
  if (serial === 999) throw new Error('Storage format has exhausted its instance IDs');
  return prefix + String(serial + 1).padStart(3, '0');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readInstance(value: unknown): StorageInstanceConfiguration {
  if (
    !isRecord(value) ||
    (value.type !== 'standard' && value.type !== 'auxiliary') ||
    typeof value.format !== 'string' ||
    typeof value.formatVersion !== 'number' ||
    typeof value.id !== 'string' ||
    typeof value.formatComment !== 'string' ||
    !value.formatComment.trim() ||
    !isRecord(value.config)
  )
    throw new Error('Invalid storage instance configuration');
  const key: StorageFormatKey = {
    type: value.type,
    format: value.format,
    formatVersion: value.formatVersion,
  };
  if (!storageInstanceSerial(key, value.id))
    throw new Error('Storage instance ID does not match its format');
  return {
    id: value.id,
    type: value.type,
    format: value.format,
    formatVersion: value.formatVersion,
    formatComment: value.formatComment,
    config: value.config as StorageConnectionConfig,
  };
}

function parseLayout(bytes: Uint8Array | undefined): StorageLayout | undefined {
  if (bytes === undefined) return undefined;
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (
    !isRecord(value) ||
    typeof value.configRevision !== 'number' ||
    !Number.isSafeInteger(value.configRevision) ||
    value.configRevision < 1 ||
    typeof value.primaryStorageId !== 'string' ||
    !Array.isArray(value.activeStorages)
  )
    throw new Error('Invalid storage layout');
  const configRevision = value.configRevision;
  const activeStorages = value.activeStorages.map(readInstance);
  if (new Set(activeStorages.map(({ id }) => id)).size !== activeStorages.length)
    throw new Error('Duplicate storage instance ID');
  const primary = activeStorages.find(({ id }) => id === value.primaryStorageId);
  if (primary?.type !== 'standard')
    throw new Error('Storage layout requires an active standard primary');
  if (value.publications !== undefined && !Array.isArray(value.publications))
    throw new Error('Invalid storage publication history');
  const publications = value.publications?.map(readStoragePublicationRecord);
  if (
    publications &&
    new Set(publications.map(({ request }) => request.operationId)).size !== publications.length
  )
    throw new Error('Duplicate storage publication operation');
  const pendingPublication =
    value.pendingPublication === undefined
      ? undefined
      : readPendingStoragePublication(value.pendingPublication);
  if (
    pendingPublication &&
    (pendingPublication.synchronous === 'online' ||
      pendingPublication.expectedRevision >= value.configRevision ||
      publications?.some(({ request }) => request.operationId === pendingPublication.operationId))
  )
    throw new Error('Invalid pending storage publication');
  const managedInstances =
    value.managedInstances === undefined
      ? undefined
      : readManagedStorageInstances(value.managedInstances);
  const storageCommands =
    value.storageCommands === undefined
      ? undefined
      : readStorageControlCommands(value.storageCommands);
  const replication =
    value.replication === undefined ? undefined : readStorageReplicationLayout(value.replication);
  if (value.retiredStorages !== undefined && !Array.isArray(value.retiredStorages))
    throw new Error('Invalid retired storage history');
  const retiredStorages = value.retiredStorages?.map(readRetiredStorage);
  if (
    retiredStorages &&
    (new Set([...activeStorages, ...retiredStorages].map(({ id }) => id)).size !==
      activeStorages.length + retiredStorages.length ||
      retiredStorages.some(({ retiredRevision }) => retiredRevision > configRevision))
  )
    throw new Error('Invalid retired storage history');
  if (value.cleanupOperations !== undefined && !Array.isArray(value.cleanupOperations))
    throw new Error('Invalid storage cleanup history');
  const cleanupOperations = value.cleanupOperations?.map(readStorageCleanupRecord);
  if (
    cleanupOperations &&
    (new Set(cleanupOperations.map(({ targetId }) => targetId)).size !== cleanupOperations.length ||
      cleanupOperations.some((operation) => {
        const { targetId, expectedRevision } = operation;
        const retired = retiredStorages?.find(({ id }) => id === targetId);
        return (
          !retired?.cleanupProof ||
          ('inventory' in operation &&
            (!retired.cleanupProof.files || retired.cleanupProof.formerPrimary)) ||
          expectedRevision < retired.retiredRevision ||
          expectedRevision >= configRevision ||
          (operation.state === 'done' &&
            operation.dismissal !== undefined &&
            operation.dismissal.expectedRevision >= configRevision)
        );
      }))
  )
    throw new Error('Invalid storage cleanup history');
  if (value.storageCreations !== undefined && !Array.isArray(value.storageCreations))
    throw new Error('Invalid storage creation history');
  const storageCreations = value.storageCreations?.map((entry: unknown) =>
    readStorageCreation(entry, readInstance),
  );
  if (
    storageCreations &&
    (new Set(storageCreations.map(({ target }) => target.id)).size !== storageCreations.length ||
      storageCreations.filter(({ state }) => state === 'pending' || state === 'running').length >
        1 ||
      storageCreations.some(({ target, sourceId, expectedRevision, state }) => {
        const published = [...activeStorages, ...(retiredStorages ?? [])].some(
          ({ id }) => target.id === id,
        );
        return (
          expectedRevision >= configRevision ||
          (state === 'completed') !== published ||
          ((state === 'pending' || state === 'running') && sourceId !== primary.id)
        );
      }))
  )
    throw new Error('Invalid storage creation history');
  const synchronousStorageIds = value.synchronousStorageIds;
  if (
    synchronousStorageIds !== undefined &&
    (!Array.isArray(synchronousStorageIds) ||
      !synchronousStorageIds.includes(primary.id) ||
      new Set(synchronousStorageIds).size !== synchronousStorageIds.length ||
      synchronousStorageIds.some(
        (entry) => !activeStorages.some(({ id, type }) => entry === id && type === 'standard'),
      ))
  )
    throw new Error('Invalid synchronous storage destinations');
  const synchronousStorageIdentities =
    value.synchronousStorageIdentities === undefined
      ? undefined
      : readSynchronousStorageIdentities(value.synchronousStorageIdentities);
  if (
    synchronousStorageIdentities &&
    Object.keys(synchronousStorageIdentities).some((id) => !synchronousStorageIds?.includes(id))
  )
    throw new Error('Invalid synchronous storage identity membership');
  if (value.scheduledRetirements !== undefined && !Array.isArray(value.scheduledRetirements))
    throw new Error('Invalid scheduled storage retirements');
  const scheduledRetirements = value.scheduledRetirements?.map(readScheduledStorageRetirement);
  if (
    scheduledRetirements &&
    (new Set(scheduledRetirements.map(({ targetId }) => targetId)).size !==
      scheduledRetirements.length ||
      scheduledRetirements.some((entry) => {
        const { targetId, expectedRevision, cleanupProof, retireAt } = entry;
        const instance = activeStorages.find(({ id }) => id === targetId);
        const migration = isMigrationRetirement(storageCreations, entry);
        return (
          !instance ||
          (targetId === primary.id) !== (retireAt === null) ||
          (retireAt === null && !migration) ||
          (targetId === pendingPublication?.targetId && !migration) ||
          expectedRevision >= configRevision ||
          (cleanupProof && !isDeepStrictEqual(cleanupProof.config, instance.config))
        );
      }))
  )
    throw new Error('Invalid scheduled storage retirements');
  const emptyStartup =
    value.emptyStartup === undefined
      ? undefined
      : readEmptyStorageStartup(value.emptyStartup, readInstance);
  if (
    emptyStartup &&
    (emptyStartup.sourceId !== primary.id ||
      emptyStartup.expectedRevision !== configRevision - 1 ||
      [
        ...activeStorages,
        ...(retiredStorages ?? []),
        ...(storageCreations ?? []).map(({ target }) => target),
      ].some(({ id }) => id === emptyStartup.target.id) ||
      pendingPublication ||
      storageCreations?.some(({ state }) => state === 'pending' || state === 'running'))
  )
    throw new Error('Invalid empty startup storage reservation');
  const operationIds = [
    ...(emptyStartup ? [emptyStartup.operationId] : []),
    ...(scheduledRetirements?.map(({ operationId }) => operationId) ?? []),
    ...(publications?.map(({ request }) => request.operationId) ?? []),
    ...(pendingPublication ? [pendingPublication.operationId] : []),
    ...(storageCommands?.map(({ operationId }) => operationId) ?? []),
    ...(retiredStorages?.map(({ operationId }) => operationId) ?? []),
    ...(cleanupOperations?.flatMap((operation) =>
      operation.state === 'done' && operation.dismissal
        ? [operation.operationId, operation.dismissal.operationId]
        : [operation.operationId],
    ) ?? []),
    ...(storageCreations?.map(({ operationId }) => operationId) ?? []),
  ];
  if (new Set(operationIds).size !== operationIds.length)
    throw new Error('storage_control_operation_conflict');
  if (
    replication?.targets.includes(primary.id) ||
    replication?.targets.some((id) => !activeStorages.some((instance) => instance.id === id)) ||
    (pendingPublication && pendingPublication.online?.epoch !== replication?.epoch)
  )
    throw new Error('Invalid storage replication destination');
  const legacyUpgrade =
    value.legacyUpgrade === undefined ? undefined : readStorageLegacyUpgrade(value.legacyUpgrade);
  if (
    legacyUpgrade &&
    (replication ||
      pendingPublication ||
      storageCreations?.some(({ state }) => state === 'pending' || state === 'running') ||
      !legacyUpgrade.members.some(({ id }) => id === primary.id) ||
      legacyUpgrade.members.some(({ id }) => !synchronousStorageIds?.includes(id)))
  )
    throw new Error('Invalid legacy storage transition');
  return {
    configRevision: value.configRevision,
    primaryStorageId: value.primaryStorageId,
    activeStorages,
    ...(pendingPublication ? { pendingPublication } : {}),
    ...(publications ? { publications } : {}),
    ...(managedInstances ? { managedInstances } : {}),
    ...(storageCommands ? { storageCommands } : {}),
    ...(replication ? { replication } : {}),
    ...(retiredStorages ? { retiredStorages } : {}),
    ...(scheduledRetirements ? { scheduledRetirements } : {}),
    ...(cleanupOperations ? { cleanupOperations } : {}),
    ...(storageCreations ? { storageCreations } : {}),
    ...(emptyStartup ? { emptyStartup } : {}),
    ...(synchronousStorageIds ? { synchronousStorageIds } : {}),
    ...(synchronousStorageIdentities ? { synchronousStorageIdentities } : {}),
    ...(legacyUpgrade ? { legacyUpgrade } : {}),
  };
}

interface StorageLayoutUpdate<Result> {
  readonly value: Result;
  readonly next?: StorageLayout;
  readonly beforeReplace?: () => void;
}

export type StoragePublicationQueue = <Result>(
  update: (current: StorageLayout | undefined) => Promise<StorageLayoutUpdate<Result>>,
) => Promise<Result>;

export type StorageRetirementMutation = StoragePublicationQueue;
export type StorageCleanupMutation = StoragePublicationQueue;
export type StorageCreationMutation = StoragePublicationQueue;

export type StoragePublicationCompletion = (
  current: StorageLayout,
  result: PublicationResult,
  epoch?: VerifiedStorageEpoch,
) => Promise<StorageLayout>;

function encodeLayout(layout: StorageLayout): Buffer {
  return Buffer.from(JSON.stringify(layout, null, 2) + '\n');
}

function assertPublicationCapacity(layout: StorageLayout): void {
  if (!layout.pendingPublication) return;
  const outcomes: PublicationResult[] = [{ state: 'committed' }, largestRejectedPublication()];
  const online = layout.pendingPublication.online;
  const { sourceId, targetId } = layout.pendingPublication;
  // Missing followers use space in both the active transition and its committed receipt.
  const reservedEpoch = online && {
    epoch: '00000000-0000-0000-0000-000000000000',
    previous: { ...online, sequence: Number.MAX_SAFE_INTEGER },
    verified: [sourceId, targetId],
    requiresBaseline: layout.activeStorages
      .filter(
        ({ id, type }) =>
          type === 'standard' && id !== targetId && layout.replication?.targets.includes(id),
      )
      .map(({ id }) => id),
  };
  if (
    !Number.isSafeInteger(layout.configRevision + 1) ||
    outcomes.some(
      (result) =>
        encodeLayout(
          finishStoragePublication(
            layout,
            result,
            result.state === 'committed' ? reservedEpoch : undefined,
          ),
        ).byteLength > maxLayoutBytes,
    )
  )
    throw new Error('storage_publication_layout_capacity');
}

function layoutPaths(dataRoot: string) {
  if (!isAbsolute(dataRoot)) throw new Error('Storage data root must be absolute');
  return {
    layout: join(dataRoot, 'db.json'),
    published: join(dataRoot, 'db', '.storage-layout-initialized'),
    recovery: join(dataRoot, 'db', '.storage-layout-recovery'),
  };
}

type StorageLayoutPaths = ReturnType<typeof layoutPaths>;

export class StorageLayoutStore {
  readonly #paths: StorageLayoutPaths;

  constructor(dataRoot: string) {
    this.#paths = layoutPaths(dataRoot);
  }

  async read(): Promise<StorageLayout | undefined> {
    return parseLayout((await readPrivateBytesFile(this.#paths.layout, maxLayoutBytes))?.bytes);
  }

  async hasPublishedLayout(): Promise<boolean> {
    return (await readPrivateBytesFile(this.#paths.published, 100)) !== undefined;
  }

  async markPublishedLayout(): Promise<void> {
    if (!(await this.hasPublishedLayout()))
      await writePrivateTextFile(this.#paths.published, '1\n');
  }

  /** A missing route may only be reconstructed from a sealed copy of the last commit. */
  async recoverMissingLayout(): Promise<StorageLayout | undefined> {
    let recovered: StorageLayout | undefined;
    await updatePrivateBytesFile(this.#paths.layout, maxLayoutBytes, async (content) => {
      if (content) {
        recovered = parseLayout(content.bytes);
        return undefined;
      }
      const record = await readPrivateBytesFile(this.#paths.recovery, maxLayoutBytes + 128);
      if (!record) return undefined;
      const evidence: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(record.bytes),
      );
      if (!isRecord(evidence) || (evidence.state !== 'uncertain' && evidence.state !== 'committed'))
        throw new Error('Invalid storage layout recovery evidence');
      if (evidence.state !== 'committed') return undefined;
      if (!isRecord(evidence.layout)) throw new Error('Missing committed storage layout evidence');
      const encoded = Buffer.from(JSON.stringify(evidence.layout, null, 2) + '\n');
      recovered = parseLayout(encoded);
      return encoded;
    });
    return recovered;
  }

  transact<Result>(
    update: (current: StorageLayout | undefined) => Promise<StorageLayoutUpdate<Result>>,
  ): Promise<Result> {
    return transactLayout(this.#paths, 'configuration', update);
  }

  compareAndSwap(
    expectedRevision: number,
    update: (current: StorageLayout) => Promise<Omit<StorageLayout, 'configRevision'>>,
  ): Promise<StorageLayout> {
    return this.transact(async (current) => {
      if (current?.configRevision !== expectedRevision)
        throw new Error('storage_config_revision_conflict');
      const next = { ...(await update(current)), configRevision: expectedRevision + 1 };
      return { value: next, next };
    });
  }
}

type LayoutMutation =
  | 'initialize'
  | 'configuration'
  | 'queue'
  | 'complete'
  | 'retire'
  | 'cleanup'
  | 'creation'
  | 'legacyUpgrade'
  | 'emptyStartup';

async function transactLayout<Result>(
  paths: StorageLayoutPaths,
  mutation: LayoutMutation,
  update: (current: StorageLayout | undefined) => Promise<StorageLayoutUpdate<Result>>,
): Promise<Result> {
  let outcome: StorageLayoutUpdate<Result> | undefined;
  let replacement: { layout: StorageLayout; bytes: Buffer } | undefined;
  await updatePrivateBytesFile(
    paths.layout,
    maxLayoutBytes,
    async (content) => {
      const current = parseLayout(content?.bytes);
      outcome = await update(structuredClone(current));
      if (outcome.next === undefined) return undefined;
      if (!current && mutation !== 'initialize') throw new Error('storage_layout_missing');
      const supplied = encodeLayout(outcome.next);
      if (supplied.byteLength > maxLayoutBytes) throw new Error('Invalid storage layout size');
      const next = parseLayout(supplied)!;
      const sourceReplacement =
        current && mutation === 'creation' && completesStorageSourceReplacement(current, next);
      const retirementReschedule =
        current &&
        (mutation === 'complete' || mutation === 'creation') &&
        current.primaryStorageId !== next.primaryStorageId &&
        isDeepStrictEqual(
          next.scheduledRetirements,
          retirementScheduleAfterPrimaryChange(
            current,
            next.primaryStorageId,
            next.scheduledRetirements?.find(({ targetId }) => targetId === current.primaryStorageId)
              ?.retireAt ?? 0,
          ),
        );
      const emptyPublication =
        current && mutation === 'emptyStartup' && completesEmptyStorageStartup(current, next);
      if (
        mutation !== 'emptyStartup' &&
        !isDeepStrictEqual(current?.emptyStartup, next.emptyStartup)
      )
        throw new Error('storage_empty_startup_reservation_conflict');
      if (next.configRevision !== (current?.configRevision ?? 0) + 1)
        throw new Error('Storage layout revision must advance by one');
      if (
        current &&
        mutation !== 'complete' &&
        mutation !== 'creation' &&
        !emptyPublication &&
        next.primaryStorageId !== current.primaryStorageId
      )
        throw new Error('storage_primary_change_requires_publication');
      if (
        mutation !== 'creation' &&
        mutation !== 'emptyStartup' &&
        (!isDeepStrictEqual(current?.storageCreations, next.storageCreations) ||
          current?.storageCreations?.some(
            ({ state }) => state === 'pending' || state === 'running',
          ))
      )
        throw new Error('storage_creation_pending');
      if (
        current &&
        mutation !== 'creation' &&
        mutation !== 'retire' &&
        mutation !== 'legacyUpgrade' &&
        !emptyPublication &&
        !isDeepStrictEqual(current.synchronousStorageIds, next.synchronousStorageIds)
      )
        throw new Error('storage_synchronous_change_requires_creation');
      if (
        mutation !== 'retire' &&
        mutation !== 'legacyUpgrade' &&
        !sourceReplacement &&
        !emptyPublication &&
        !isDeepStrictEqual(current?.synchronousStorageIdentities, next.synchronousStorageIdentities)
      )
        throw new Error('storage_synchronous_identity_change_requires_upgrade');
      if (
        mutation !== 'legacyUpgrade' &&
        mutation !== 'emptyStartup' &&
        (current?.legacyUpgrade || next.legacyUpgrade)
      )
        throw new Error('storage_legacy_upgrade_pending');
      if (
        current &&
        mutation !== 'retire' &&
        ((!sourceReplacement &&
          !retirementReschedule &&
          !emptyPublication &&
          !isDeepStrictEqual(current.scheduledRetirements, next.scheduledRetirements)) ||
          (!isDeepStrictEqual(current.retiredStorages, next.retiredStorages) &&
            (mutation !== 'cleanup' || !completesStorageCleanup(current, next))) ||
          current.activeStorages.some(
            ({ id }) => !next.activeStorages.some((candidate) => candidate.id === id),
          ))
      )
        throw new Error('storage_instance_change_requires_retirement');
      if (current && mutation === 'configuration') {
        const definitions = new Map(
          current.activeStorages.map((instance) => [instance.id, instance]),
        );
        for (const instance of next.activeStorages) {
          const previous = definitions.get(instance.id);
          if (previous && !isDeepStrictEqual(previous, instance))
            throw new Error('storage_instance_definition_conflict');
        }
      }
      if (
        mutation !== 'cleanup' &&
        !isDeepStrictEqual(current?.cleanupOperations, next.cleanupOperations)
      )
        throw new Error('storage_cleanup_history_conflict');
      if (
        mutation !== 'complete' &&
        JSON.stringify(current?.publications) !== JSON.stringify(next.publications)
      )
        throw new Error('storage_publication_history_conflict');
      if (
        mutation !== 'queue' &&
        mutation !== 'complete' &&
        JSON.stringify(current?.pendingPublication) !== JSON.stringify(next.pendingPublication)
      )
        throw new Error('storage_publication_pending');
      assertPublicationCapacity(next);
      if (
        next.storageCreations?.some(({ state }) => state === 'pending') &&
        (!Number.isSafeInteger(next.configRevision + 5) ||
          storageCreationOutcomes(next).some(
            (outcome) =>
              encodeLayout(outcome).byteLength + storageCreationReservedBytes(next) >
              maxLayoutBytes,
          ))
      )
        throw new Error('storage_creation_layout_capacity');
      // Invalidate the previous receipt before replacing db.json. A crash must not allow
      // recovery to an earlier primary when the layout's atomic replacement is uncertain.
      await writePrivateTextFile(paths.recovery, '{"state":"uncertain"}\n');
      replacement = { layout: next, bytes: encodeLayout(next) };
      return replacement.bytes;
    },
    () => outcome?.beforeReplace?.(),
  );
  if (!outcome) throw new Error('Storage layout transaction did not execute');
  const sealed = replacement;
  if (sealed) {
    // Reacquire the same lock before sealing, so a later concurrent layout cannot be
    // superseded by this transaction's receipt. db.json remains the commit point.
    await updatePrivateBytesFile(paths.layout, maxLayoutBytes, async (content) => {
      if (content && sealed.bytes.equals(content.bytes))
        await writePrivateTextFile(
          paths.recovery,
          JSON.stringify({ state: 'committed', layout: sealed.layout }) + '\n',
        );
      return undefined;
    });
  }
  return outcome.value;
}

/** Internal boot capabilities. The public layout object exposes only configuration writes. */
export function createManagedStorageLayout(dataRoot: string) {
  const paths = layoutPaths(dataRoot);
  const layout = new StorageLayoutStore(dataRoot);
  const queue: StoragePublicationQueue = (update) => transactLayout(paths, 'queue', update);
  const publish: StoragePublicationQueue = (update) => transactLayout(paths, 'complete', update);
  const retire: StorageRetirementMutation = (update) => transactLayout(paths, 'retire', update);
  const cleanup: StorageCleanupMutation = (update) => transactLayout(paths, 'cleanup', update);
  const creation: StorageCreationMutation = (update) => transactLayout(paths, 'creation', update);
  const emptyStartup: StoragePublicationQueue = (update) =>
    transactLayout(paths, 'emptyStartup', update);
  const upgrade: StoragePublicationQueue = (update) =>
    transactLayout(paths, 'legacyUpgrade', update);
  const complete: StoragePublicationCompletion = (current, result, epoch) =>
    transactLayout(paths, 'complete', async (latest) => {
      if (JSON.stringify(latest) !== JSON.stringify(current))
        throw new Error('storage_config_revision_conflict');
      const next = finishStoragePublication(current, result, epoch);
      return { value: next, next };
    });
  return {
    layout,
    queue,
    publish,
    retire,
    cleanup,
    creation,
    emptyStartup,
    upgrade,
    complete,
    initialize(initial: StorageLayout): Promise<void> {
      return transactLayout(paths, 'initialize', async (current) => {
        if (current || (await layout.hasPublishedLayout()))
          throw new Error('storage_config_revision_conflict');
        return { value: undefined, next: initial };
      });
    },
  };
}
