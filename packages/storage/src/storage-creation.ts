import { createLogger } from '@hh/observability';
import { isDeepStrictEqual } from 'node:util';
import type { StorageService } from './api.js';
import {
  StorageCheckError,
  storageFormatKey,
  type StorageManagedProvisionContext,
  type StorageBackend,
  type StorageCheckResult,
  type StorageFormatRegistration,
  type StorageOpenContext,
  type StorageStartupMigrationProgress,
} from './backend.js';
import type {
  StorageCreationMutation,
  StorageInstanceConfiguration,
  StorageLayout,
} from './layout.js';
import {
  storageMigrationAliases,
  storageMigrationFingerprintMatches,
  storageMigrationIdentityMatches,
  verifyStorageMigration,
  type StorageDirectMigrationOptions,
  type StorageMigrationFingerprint,
  type StorageMigrationIdentity,
  type StorageMigrationMethod,
} from './migration.js';
import {
  retirementScheduleAfterPrimaryChange,
  storageRetirementDelayMs,
  type StorageCleanupProof,
} from './retirement.js';
import { hasLegacyStandardTargets, isStorageOperationName } from './storage-control-state.js';

const log = createLogger('storage-manager');
const phases = ['copying', 'checking', 'verifying', 'publishing'] as const;
type CreationPhase = (typeof phases)[number];
const failures = [
  'storage_creation_interrupted',
  'storage_creation_source_changed',
  'storage_creation_copy_failed',
  'storage_creation_check_failed',
  'storage_creation_verify_failed',
  'storage_managed_format_unavailable',
  'storage_migration_alias',
  'storage_migration_identity_changed',
  'storage_migration_incompatible_format',
  'storage_migration_schema_mismatch',
  'storage_migration_foreign_key_mismatch',
  'storage_migration_target_has_sidecars',
  'storage_migration_target_mismatch',
  'storage_check_file_missing',
  'storage_check_invalid_schema_version',
  'storage_check_integrity_failed',
  'storage_check_foreign_key_failed',
] as const;
type CreationFailure = (typeof failures)[number];
const identityLimit = 4096;
const cleanupProofLimit = 16_384;

interface CreationSettings {
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly sourceId: string;
  readonly sourceIdentity: StorageMigrationIdentity;
  readonly target: StorageInstanceConfiguration;
  readonly method: StorageMigrationMethod;
  readonly verifyData: boolean;
  readonly makePrimary: boolean;
  /** The completed creation schedules the former primary for retirement. */
  readonly sourceRetirementId?: string;
  readonly automaticFileUpgrade?: true;
  /** Older builds recorded attempted file copies without a registered source backend. */
  readonly sourceWithoutBackend?: true;
}

export type StorageCreationRecord = CreationSettings &
  (
    | { readonly state: 'pending' }
    | { readonly state: 'completed' }
    | { readonly state: 'running'; readonly phase: CreationPhase }
    | { readonly state: 'failed'; readonly phase: CreationPhase; readonly error: CreationFailure }
  );

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readStorageCreation(
  value: unknown,
  readTarget: (data: unknown) => StorageInstanceConfiguration,
): StorageCreationRecord {
  // Older automatic upgrades used method=physical and a retirement ID without a mode flag.
  const legacyFileUpgrade =
    record(value) && value.method === 'physical' && value.sourceRetirementId !== undefined;
  if (
    !record(value) ||
    !isStorageOperationName(value.operationId) ||
    !isStorageOperationName(value.sourceId) ||
    typeof value.expectedRevision !== 'number' ||
    !Number.isSafeInteger(value.expectedRevision) ||
    value.expectedRevision < 1 ||
    !record(value.sourceIdentity) ||
    typeof value.sourceIdentity.location !== 'string' ||
    !value.sourceIdentity.location ||
    value.sourceIdentity.location.length > identityLimit ||
    (value.sourceIdentity.fileKey !== undefined &&
      (typeof value.sourceIdentity.fileKey !== 'string' ||
        !value.sourceIdentity.fileKey ||
        value.sourceIdentity.fileKey.length > identityLimit)) ||
    (value.method !== 'logical' && value.method !== 'physical') ||
    typeof value.verifyData !== 'boolean' ||
    typeof value.makePrimary !== 'boolean' ||
    (value.sourceWithoutBackend !== undefined &&
      (value.sourceWithoutBackend !== true ||
        !legacyFileUpgrade ||
        value.automaticFileUpgrade !== undefined)) ||
    (value.automaticFileUpgrade !== undefined &&
      (value.automaticFileUpgrade !== true ||
        value.method !== 'physical' ||
        !value.sourceRetirementId)) ||
    (value.sourceRetirementId !== undefined &&
      (!isStorageOperationName(value.sourceRetirementId) ||
        value.sourceRetirementId === value.operationId ||
        (value.method !== 'logical' && !legacyFileUpgrade) ||
        !value.makePrimary ||
        !value.sourceIdentity.fileKey))
  )
    throw new Error('Invalid storage creation');
  const target = readTarget(value.target);
  if (target.type !== 'standard' || target.id === value.sourceId)
    throw new Error('Invalid storage creation destination');
  const settings: CreationSettings = {
    operationId: value.operationId,
    expectedRevision: value.expectedRevision,
    sourceId: value.sourceId,
    sourceIdentity: {
      location: value.sourceIdentity.location,
      ...(value.sourceIdentity.fileKey ? { fileKey: value.sourceIdentity.fileKey } : {}),
    },
    target,
    method: value.method,
    verifyData: value.verifyData,
    makePrimary: value.makePrimary,
    ...(legacyFileUpgrade && !value.sourceWithoutBackend
      ? { automaticFileUpgrade: true as const }
      : {}),
    ...(value.sourceWithoutBackend === true ? { sourceWithoutBackend: true as const } : {}),
    ...(value.sourceRetirementId === undefined
      ? {}
      : { sourceRetirementId: value.sourceRetirementId }),
  };
  if (value.state === 'pending' || value.state === 'completed')
    return { ...settings, state: value.state };
  const phase = phases.find((candidate) => candidate === value.phase);
  if (phase && value.state === 'running') return { ...settings, state: 'running', phase };
  const error = failures.find((candidate) => candidate === value.error);
  if (phase && error && value.state === 'failed')
    return { ...settings, state: 'failed', phase, error };
  throw new Error('Invalid storage creation state');
}

export function replaceCreation(
  layout: StorageLayout,
  creation: StorageCreationRecord,
): StorageLayout {
  return {
    ...layout,
    configRevision: layout.configRevision + 1,
    storageCreations: (layout.storageCreations ?? []).map((current) =>
      current.operationId === creation.operationId ? creation : current,
    ),
  };
}

export function canReplaceStorageSource(
  layout: StorageLayout,
  sourceId: string,
  automaticFileUpgrade = false,
): boolean {
  return (
    layout.primaryStorageId === sourceId &&
    !layout.replication &&
    !layout.legacyUpgrade &&
    (automaticFileUpgrade ||
      layout.activeStorages.filter(({ type }) => type === 'standard').length === 1)
  );
}

function replacementSource(layout: StorageLayout, creation: StorageCreationRecord) {
  if (
    !creation.sourceRetirementId ||
    !canReplaceStorageSource(layout, creation.sourceId, creation.automaticFileUpgrade)
  )
    throw new Error('storage_creation_source_changed');
  return layout.activeStorages.find(({ id }) => id === creation.sourceId)!;
}

function replacementTopology(layout: StorageLayout, creation: StorageCreationRecord) {
  return {
    synchronousStorageIds: [
      ...(layout.synchronousStorageIds ?? [creation.sourceId]),
      creation.target.id,
    ],
    synchronousStorageIdentities: {
      ...layout.synchronousStorageIdentities,
      [creation.sourceId]: {
        ...creation.sourceIdentity,
        fileKey: creation.sourceIdentity.fileKey!,
      },
    },
  };
}

function publishCreation(
  layout: StorageLayout,
  creation: StorageCreationRecord,
  identity: StorageMigrationIdentity,
  cleanupProof?: StorageCleanupProof,
): StorageLayout {
  const id = creation.target.id;
  const completed = replaceCreation(layout, { ...creation, state: 'completed' });
  if (creation.sourceRetirementId) {
    const source = replacementSource(layout, creation);
    return {
      ...completed,
      activeStorages: [...layout.activeStorages, creation.target],
      primaryStorageId: id,
      ...replacementTopology(layout, creation),
      scheduledRetirements: [
        ...(layout.scheduledRetirements ?? []).filter(({ targetId }) => targetId !== source.id),
        {
          targetId: source.id,
          operationId: creation.sourceRetirementId,
          expectedRevision: layout.configRevision,
          retireAt: Date.now() + storageRetirementDelayMs,
          ...(cleanupProof ? { cleanupProof } : {}),
        },
      ],
      managedInstances: {
        ...layout.managedInstances,
        [id]: { operationId: creation.operationId, ready: true, identity },
      },
    };
  }
  const scheduledRetirements = creation.makePrimary
    ? retirementScheduleAfterPrimaryChange(layout, id)
    : layout.scheduledRetirements;
  return {
    ...completed,
    activeStorages: [...layout.activeStorages, creation.target],
    primaryStorageId: creation.makePrimary ? id : layout.primaryStorageId,
    ...(scheduledRetirements && { scheduledRetirements }),
    managedInstances: {
      ...layout.managedInstances,
      [id]: { operationId: creation.operationId, ready: true, identity },
    },
    synchronousStorageIds: [...(layout.synchronousStorageIds ?? [creation.sourceId]), id],
  };
}

/** A completed source replacement binds the preserved v1 peer and its retirement schedule. */
export function completesStorageSourceReplacement(current: StorageLayout, next: StorageLayout) {
  const creation = current.storageCreations?.find(
    (entry) =>
      entry.state === 'running' && entry.phase === 'publishing' && entry.sourceRetirementId,
  );
  if (
    creation?.state !== 'running' ||
    !canReplaceStorageSource(current, creation.sourceId, creation.automaticFileUpgrade)
  )
    return false;
  const { phase: _phase, ...settings } = creation;
  const completed = next.storageCreations?.find(
    ({ operationId }) => operationId === creation.operationId,
  );
  const scheduled = next.scheduledRetirements?.at(-1);
  const source = current.activeStorages.find(({ id }) => id === creation.sourceId)!;
  const topology = replacementTopology(current, creation);
  return (
    !!scheduled &&
    next.primaryStorageId === creation.target.id &&
    isDeepStrictEqual(next.synchronousStorageIds, topology.synchronousStorageIds) &&
    isDeepStrictEqual(next.synchronousStorageIdentities, topology.synchronousStorageIdentities) &&
    isDeepStrictEqual(next.activeStorages, [...current.activeStorages, creation.target]) &&
    isDeepStrictEqual(
      next.scheduledRetirements?.slice(0, -1),
      (current.scheduledRetirements ?? []).filter(({ targetId }) => targetId !== source.id),
    ) &&
    isDeepStrictEqual(completed, { ...settings, state: 'completed' }) &&
    scheduled.targetId === source.id &&
    scheduled.operationId === creation.sourceRetirementId &&
    scheduled.expectedRevision === current.configRevision &&
    (!scheduled.cleanupProof ||
      storageMigrationIdentityMatches(scheduled.cleanupProof.identity, creation.sourceIdentity))
  );
}

export function storageCreationOutcomes(layout: StorageLayout): readonly StorageLayout[] {
  const pending = layout.storageCreations?.find(({ state }) => state === 'pending');
  if (!pending) return [];
  // Each code unit can be escaped as six JSON bytes. Reserve for the largest valid identity.
  const padded = '\u0000'.repeat(identityLimit);
  const largestError = failures.reduce((a, b) => (a.length >= b.length ? a : b));
  const largestPhase = phases.reduce((a, b) => (a.length >= b.length ? a : b));
  return [
    replaceCreation(layout, { ...pending, state: 'running', phase: largestPhase }),
    replaceCreation(layout, {
      ...pending,
      state: 'failed',
      phase: largestPhase,
      error: largestError,
    }),
    publishCreation(layout, pending, { location: padded, fileKey: padded }),
  ].map((outcome) => ({ ...outcome, configRevision: Number.MAX_SAFE_INTEGER }));
}

export function storageCreationReservedBytes(layout: StorageLayout): number {
  return layout.storageCreations?.some(
    ({ state, sourceRetirementId }) => state === 'pending' && sourceRetirementId,
  )
    ? cleanupProofLimit + 32
    : 0;
}

async function inspectReplacementSource<Service extends StorageService>(
  layout: StorageLayout,
  creation: StorageCreationRecord,
  registration: StorageFormatRegistration<Service> | undefined,
  dataRoot: string,
): Promise<StorageCleanupProof | undefined> {
  const source = replacementSource(layout, creation);
  const managed = layout.managedInstances?.[source.id];
  const cleanup = registration?.cleanup;
  if (!cleanup || !creation.sourceIdentity.fileKey) return undefined;
  const identity = { ...creation.sourceIdentity, fileKey: creation.sourceIdentity.fileKey };
  const provenance =
    managed?.ready &&
    managed.identity &&
    storageMigrationIdentityMatches(managed.identity, identity)
      ? { provisionOperationId: managed.operationId }
      : cleanup.allowsFormerPrimary && !managed && Object.keys(source.config).length === 0
        ? { formerPrimary: true as const }
        : undefined;
  if (!provenance) return undefined;
  const files = await cleanup
    .inspect(source.config, {
      ...provenance,
      dataRoot,
      instanceId: source.id,
      operationId: creation.sourceRetirementId!,
      expectedIdentity: identity,
      protectedIdentities: [],
    })
    .catch(() => undefined);
  if (!files?.some(({ fileKey }) => fileKey === identity.fileKey)) return undefined;
  const proof = { ...provenance, config: source.config, identity, files };
  return Buffer.byteLength(JSON.stringify(proof)) <= cleanupProofLimit ? proof : undefined;
}

interface StorageStartupCreation<Service extends StorageService> {
  readonly layout: StorageLayout;
  readonly selectedOperation?: string;
  readonly mutate: StorageCreationMutation;
  readonly backends: Map<string, StorageBackend<Service>>;
  readonly format: (
    target: StorageInstanceConfiguration,
  ) => StorageFormatRegistration<Service> | undefined;
  readonly context: Omit<StorageOpenContext, 'instanceId'>;
  readonly assertCurrent?: () => void;
  readonly preparePublication: (next: StorageLayout) => Promise<void>;
  readonly reopenSource?: (
    instance: StorageInstanceConfiguration,
  ) => Promise<StorageBackend<Service>>;
}

class StorageCreationExpired extends Error {}

function knownFailure(error: unknown, fallback: CreationFailure): CreationFailure {
  return (
    (error instanceof Error && failures.find((reason) => reason === error.message)) || fallback
  );
}

function checkMetadata(metadata: Partial<StorageCheckResult>) {
  return Object.fromEntries(
    (['schemaVersion', 'rowCount', 'mainBytes', 'walBytes'] as const).flatMap((key) => {
      const count = metadata[key];
      return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
        ? [[key, count]]
        : [];
    }),
  );
}

export async function applyStartupCreation<Service extends StorageService>({
  layout,
  selectedOperation,
  mutate,
  backends,
  format,
  context,
  assertCurrent,
  preparePublication,
  reopenSource,
}: StorageStartupCreation<Service>): Promise<StorageLayout> {
  const creation = layout.storageCreations?.find(
    ({ state }) => state === 'pending' || state === 'running',
  );
  if (!creation || !context.exclusive) return layout;
  function change(
    record: StorageCreationRecord,
    publishIdentity?: StorageMigrationIdentity,
    cleanupProof?: StorageCleanupProof,
  ) {
    return mutate(async (current) => {
      if (!current || current.configRevision !== layout.configRevision)
        throw new Error('storage_config_revision_conflict');
      const next = publishIdentity
        ? publishCreation(current, record, publishIdentity, cleanupProof)
        : replaceCreation(current, record);
      return {
        value: next,
        next,
        ...(publishIdentity &&
          assertCurrent && {
            beforeReplace() {
              try {
                assertCurrent();
              } catch (error) {
                throw new StorageCreationExpired('storage_creation_interrupted', { cause: error });
              }
            },
          }),
      };
    }).then((updated) => (layout = updated));
  }
  if (creation.sourceWithoutBackend || creation.state === 'running')
    return change({
      ...creation,
      state: 'failed',
      phase: creation.state === 'running' ? creation.phase : 'copying',
      error: 'storage_creation_interrupted',
    });
  if (selectedOperation !== creation.operationId) return layout;

  let phase: CreationPhase = 'copying';
  let failure: CreationFailure = 'storage_creation_source_changed';
  const targetId = creation.target.id;
  const diagnostic = {
    operationId: creation.operationId,
    instanceId: targetId,
    backend: creation.target.format,
  };
  const { reportStartupMigration } = context;
  const canRecoverSource = !creation.sourceWithoutBackend;
  const report = reportStartupMigration
    ? (progress: StorageStartupMigrationProgress) =>
        reportStartupMigration({
          ...progress,
          operationId: diagnostic.operationId,
          canRecoverSource,
        })
    : undefined;
  let progress: Promise<void> = Promise.resolve();
  let reportError: unknown;
  let lastReport = -Infinity;
  let targetIdentity: StorageMigrationIdentity;
  let sourceFingerprint: StorageMigrationFingerprint | undefined;
  let cleanupProof: StorageCleanupProof | undefined;
  async function fail(error: unknown) {
    await progress;
    await backends.get(targetId)?.close();
    backends.delete(targetId);
    const reason = knownFailure(error, failure);
    log.warn('storage.creation_failed', { ...diagnostic, phase, reason });
    return change({ ...creation!, state: 'failed', phase, error: reason });
  }
  async function measure<Result>(
    event: string,
    operation: () => Promise<Result>,
    metadata?: (result: Result) => Record<string, unknown>,
  ): Promise<Result> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    try {
      const result = await operation();
      log.info(event, { ...diagnostic, status: 'ok', elapsedMs: elapsed(), ...metadata?.(result) });
      return result;
    } catch (error) {
      log.warn(event, {
        ...diagnostic,
        status: 'failed',
        elapsedMs: elapsed(),
        reason: knownFailure(error, failure),
        ...(error instanceof StorageCheckError ? checkMetadata(error.metadata) : {}),
      });
      throw error;
    }
  }
  await change({ ...creation, state: 'running', phase });
  try {
    const sourceBackend = backends.get(creation.sourceId);
    const source = sourceBackend?.migration;
    const sourceFormat = layout.activeStorages.find(({ id }) => id === creation.sourceId);
    if (
      !sourceFormat ||
      !source ||
      layout.primaryStorageId !== creation.sourceId ||
      !storageMigrationIdentityMatches(creation.sourceIdentity, await source.identify()) ||
      hasLegacyStandardTargets(layout) ||
      (creation.makePrimary && layout.replication)
    )
      throw new Error('storage_creation_source_changed');
    failure = 'storage_creation_copy_failed';
    const registration = format(creation.target);
    const sourceRegistration = format(sourceFormat);
    const fileUpgrade = creation.automaticFileUpgrade ? registration?.fileUpgrade : undefined;
    const replacesSource = !!creation.sourceRetirementId;
    if (
      !registration ||
      (replacesSource &&
        !canReplaceStorageSource(layout, sourceFormat.id, creation.automaticFileUpgrade))
    )
      throw new Error('storage_managed_format_unavailable');
    await report?.({ phase: 'copy' });
    const provisionContext: StorageManagedProvisionContext = {
      ...context,
      instanceId: targetId,
      managedOperationId: creation.operationId,
    };
    const options: StorageDirectMigrationOptions = {
      method: creation.method,
      ...(report && {
        onProgress(update) {
          const now = performance.now();
          if (now - lastReport < 250 || reportError) return;
          lastReport = now;
          progress = progress
            .then(() => report({ phase: 'copy', ...update }))
            .catch((error: unknown) => {
              reportError = error;
            });
        },
      }),
    };
    const target = await measure('storage.creation_copied', async () => {
      if (creation.automaticFileUpgrade) {
        if (
          !fileUpgrade ||
          !sourceRegistration ||
          !sourceBackend ||
          !reopenSource ||
          !creation.sourceIdentity.fileKey ||
          storageFormatKey(fileUpgrade.source) !== storageFormatKey(sourceFormat)
        )
          throw new Error('storage_managed_format_unavailable');
        // Keep the runtime's data-root claim while releasing SQLite's exclusive connection.
        await sourceBackend.close();
        backends.delete(sourceFormat.id);
        try {
          const copied = await fileUpgrade.copy(
            creation.target.config,
            provisionContext,
            { ...creation.sourceIdentity, fileKey: creation.sourceIdentity.fileKey },
            {
              ...options,
              legacyRouting: sourceRegistration,
              onSourceFingerprint(fingerprint) {
                sourceFingerprint = fingerprint;
              },
            },
          );
          backends.set(targetId, copied);
          return copied;
        } finally {
          backends.set(sourceFormat.id, await reopenSource(sourceFormat));
        }
      }
      if (
        !registration.provisionManagedCopy ||
        !registration.canCopyManagedFrom?.(sourceFormat, creation.method) ||
        !!registration.managedCopyReplacesSource?.(sourceFormat, creation.method) !== replacesSource
      )
        throw new Error('storage_managed_format_unavailable');
      return registration.provisionManagedCopy(creation.target.config, provisionContext, source, {
        ...options,
        ...(sourceRegistration ? { legacyRouting: sourceRegistration } : {}),
      });
    });
    // Make outer startup cleanup responsible for this handle as soon as provisioning returns.
    backends.set(targetId, target);
    await progress;
    if (reportError) throw reportError;
    failure = 'storage_creation_check_failed';
    phase = 'checking';
    await change({ ...creation, state: 'running', phase });
    await report?.({ phase: 'check' });
    if (!target.migration || !target.check) throw new Error('storage_creation_check_unavailable');
    targetIdentity = await target.migration.identify();
    for (const [id, backend] of backends) {
      if (
        id !== targetId &&
        backend.migration &&
        storageMigrationAliases(targetIdentity, await backend.migration.identify())
      )
        throw new Error('storage_migration_alias');
    }
    await measure('storage.creation_checked', target.check.bind(target), checkMetadata);
    if (replacesSource) {
      if (creation.automaticFileUpgrade) {
        phase = 'verifying';
        failure = 'storage_creation_source_changed';
        await change({ ...creation, state: 'running', phase });
        await report?.({ phase: 'verify' });
        const reopened = backends.get(sourceFormat.id)?.migration;
        await measure('storage.creation_verified', async () => {
          if (
            !reopened ||
            !sourceFingerprint ||
            !storageMigrationFingerprintMatches(sourceFingerprint, await reopened.inspect())
          )
            throw new Error('storage_creation_source_changed');
        });
      } else {
        // The logical copy verifies the translated rows between different schemas.
        log.info('storage.creation_verified', { ...diagnostic, status: 'ok' });
      }
      cleanupProof = await inspectReplacementSource(
        layout,
        creation,
        format(sourceFormat),
        context.dataRoot,
      );
    } else if (creation.verifyData) {
      phase = 'verifying';
      failure = 'storage_creation_verify_failed';
      await change({ ...creation, state: 'running', phase });
      await report?.({ phase: 'verify' });
      const migration = target.migration;
      await measure('storage.creation_verified', () => verifyStorageMigration(source, migration));
    } else {
      log.info('storage.creation_verified', { ...diagnostic, status: 'skipped' });
    }
    const activeSource = backends.get(sourceFormat.id)?.migration;
    if (
      !activeSource ||
      !storageMigrationIdentityMatches(creation.sourceIdentity, await activeSource.identify()) ||
      !storageMigrationIdentityMatches(targetIdentity, await target.migration.identify())
    )
      throw new Error('storage_migration_identity_changed');
    phase = 'publishing';
    failure = 'storage_creation_check_failed';
    await preparePublication(publishCreation(layout, creation, targetIdentity, cleanupProof));
  } catch (error) {
    return fail(error);
  }
  await change({ ...creation, state: 'running', phase: 'publishing' });
  // A layout commit may have reached disk even when sealing its recovery receipt fails.
  // Fail startup in that case so the next process uses the actual published route.
  try {
    return await change({ ...creation, state: 'completed' }, targetIdentity, cleanupProof);
  } catch (error) {
    if (!(error instanceof StorageCreationExpired)) throw error;
    phase = 'publishing';
    return fail(error);
  }
}
