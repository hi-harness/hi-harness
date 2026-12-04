import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  ApplicationError,
  defaultStorageRetirementSchedule,
  storageInstancesCommandSchema,
  type JsonValue,
  type StorageInstanceAction,
  type StorageInstancesCommand,
  type StorageInstancesResult,
  type StorageInstancesSnapshot,
  type StorageRetirementSchedule,
} from '@hh/contracts';
import {
  acquirePrivateProcessOwner,
  listPrivateDirectoryEntries,
  preparePrivateDirectory,
} from '@hh/fs';
import { createLogger } from '@hh/observability';
import type { StorageService } from './api.js';
import {
  MissingStorageDataError,
  storageFormatKey,
  validateStorageFormatRegistration,
  type StorageBackend,
  type StorageConnectionConfig,
  type StorageFormatKey,
  type StorageFormatRegistration,
  type StorageFileUpgrade,
  type StorageOpenContext,
} from './backend.js';
import type { StorageReplicationPoint } from './replication.js';
import {
  dismissCleanedStorage,
  inspectRetiredStorage,
  performStorageCleanup,
  storageCleanupTargetAvailable,
} from './cleanup.js';
import {
  createManagedStorageLayout,
  nextStorageInstanceId,
  type StorageInstanceConfiguration,
  type StorageCleanupMutation,
  type StorageCreationMutation,
  type StorageLayout,
  type StorageLayoutStore,
  type StoragePublicationQueue,
  type StorageRetirementMutation,
} from './layout.js';
import {
  applyStartupCreation,
  canReplaceStorageSource,
  replaceCreation,
  type StorageCreationRecord,
} from './storage-creation.js';
import { StorageRouter } from './storage-routing.js';
import {
  storageMigrationAliases,
  storageMigrationIdentityMatches,
  type StorageMigrationIdentity,
} from './migration.js';
import {
  committedFormerPrimaryIdentity,
  expectedStorageIdentity,
  lastStoragePublication,
  publishPendingStorage,
  queueStoragePublication,
  storageRebaselineWithinBoundary,
  type StoragePublicationRequest,
  type StoragePublicationStatus,
} from './publication.js';
import {
  pointsEqual,
  StorageReplicationCoordinator,
  type StorageSeed,
} from './replication-coordinator.js';
import { activatePublishedStorageEpoch } from './storage-epoch.js';
import { upgradeLegacyStorage } from './storage-legacy-upgrade.js';
import {
  provisionEmptyStartupStorage,
  publishReservedEmptyStartup,
  type EmptyStorageStartup,
} from './storage-startup-empty.js';
import { hasLegacyStandardTargets } from './storage-control-state.js';
import {
  isMigrationRetirement,
  persistStorageRetirement,
  storageLifecycleHourMs,
  storageRetirementReplay,
  type StorageRetirementRequest,
  storageRetirementTarget,
  type RetiredStorageRecord,
  type StorageCleanupProof,
} from './retirement.js';

export { nextStorageInstanceId, StorageLayoutStore } from './layout.js';
export type { StorageInstanceConfiguration, StorageLayout } from './layout.js';
export type { StoragePublicationRequest, StoragePublicationStatus } from './publication.js';

export interface StorageFormatDescription extends StorageFormatKey {
  readonly formatComment: string;
  readonly configSchema: JsonValue;
}

export class StorageRegistry<Service extends StorageService = StorageService> {
  readonly #formats = new Map<string, StorageFormatRegistration<Service>>();

  registerFormat(registration: StorageFormatRegistration<Service>): void {
    const key = storageFormatKey(registration);
    if (this.#formats.has(key)) throw new Error(`Duplicate storage format: ${key}`);
    validateStorageFormatRegistration(registration);
    this.#formats.set(key, registration);
  }

  getFormat(key: StorageFormatKey): StorageFormatRegistration<Service> | undefined {
    return this.#formats.get(storageFormatKey(key));
  }

  findLocalInspector(key: StorageFormatKey) {
    const registration = this.getFormat(key);
    if (registration?.inspectLocal) return registration.inspectLocal;
    const sourceKey = storageFormatKey(key);
    for (const { fileUpgrade } of this.#formats.values()) {
      if (fileUpgrade?.inspectLocal && storageFormatKey(fileUpgrade.source) === sourceKey)
        return fileUpgrade.inspectLocal;
    }
  }

  listFormats(): ReadonlyArray<StorageFormatDescription> {
    return [...this.#formats.values()].map(
      ({ type, format, formatVersion, formatComment, configSchema }) => ({
        type,
        format,
        formatVersion,
        formatComment,
        configSchema: structuredClone(configSchema.definition),
      }),
    );
  }

  listManagedFormats(includeStartup = false): readonly StorageFormatDescription[] {
    return [...this.#formats.values()].flatMap(
      ({
        type,
        format,
        formatVersion,
        formatComment,
        managedConfigSchema,
        provisionManaged,
        provisionManagedCopy,
        identify,
      }) =>
        managedConfigSchema &&
        (provisionManaged ||
          (includeStartup && provisionManagedCopy) ||
          (type === 'auxiliary' && !identify))
          ? [
              {
                type,
                format,
                formatVersion,
                formatComment,
                configSchema: structuredClone(managedConfigSchema.definition),
              },
            ]
          : [],
    );
  }
}

type OpenFailure =
  | 'format_unavailable'
  | 'invalid_config'
  | 'missing_data'
  | 'identity_changed'
  | 'open_failed';

export type StorageInstanceStatus = Omit<StorageInstanceConfiguration, 'config'> &
  ({ readonly state: 'ready' } | { readonly state: 'failed'; readonly reason: OpenFailure });

export interface StorageManagerSnapshot {
  readonly configRevision: number;
  readonly primaryStorageId: string;
  readonly instances: readonly StorageInstanceStatus[];
  readonly publication?: StoragePublicationStatus;
}

interface InitialStorage extends StorageFormatKey {
  readonly config: StorageConnectionConfig;
}

export interface StorageManagerOptions<Service extends StorageService>
  extends Omit<StorageOpenContext, 'instanceId' | 'mode' | 'expectedIdentity'> {
  readonly registry: StorageRegistry<Service>;
  readonly initial: InitialStorage;
  /** An older file that may predate db.json and is eligible for the initial format's upgrade. */
  readonly legacyInitial?: InitialStorage;
  readonly supportsStorageStartup?: boolean;
  readonly storageStartupOperationId?: string;
  readonly assertStartupMigrationCurrent?: () => void;
}

type StorageCreateCommand = Extract<StorageInstancesCommand, { action: 'create' }>;
type StorageTargetCommand = Extract<StorageInstancesCommand, { targetId: string }>;
type StorageRetireCommand = Extract<StorageInstancesCommand, { action: 'retire' }>;
type StoragePrimaryCommand = Extract<StorageInstancesCommand, { action: 'requestPrimary' }>;

const storageLog = createLogger('storage-manager');
const storageLifecycleRetryMs = 60_000;

const storageControlConflicts = new Set([
  'storage_config_revision_conflict',
  'storage_control_operation_conflict',
  'storage_publication_operation_conflict',
  'storage_primary_route_changed',
  'storage_publication_pending',
  'storage_synchronous_retirement_requires_reconfiguration',
  'storage_replication_target_not_caught_up',
  'storage_retirement_replication_pending',
  'storage_retirement_in_progress',
  'storage_retirement_primary',
  'storage_cleanup_target_unavailable',
  'storage_managed_instance_path_exists',
  'storage_creation_pending',
  'storage_creation_layout_capacity',
  'storage_creation_source_changed',
]);

function storageControlError(error: unknown): ApplicationError {
  if (error instanceof ApplicationError) return error;
  if (error instanceof Error && error.message === 'storage_retirement_target_unavailable')
    return new ApplicationError('not_found', 'Storage instance is unavailable for retirement');
  if (error instanceof Error && storageControlConflicts.has(error.message))
    return new ApplicationError(
      'conflict',
      'Storage command conflicts with the current instance state',
    );
  if (error instanceof Error && error.message === 'storage_publication_invalid_target')
    return new ApplicationError('invalid_request', 'Invalid storage publication destination');
  return new ApplicationError('unavailable', 'Storage command could not be completed');
}

class StorageOpenError extends Error {
  constructor(
    readonly instanceId: string,
    readonly reason: OpenFailure,
    cause?: unknown,
  ) {
    super(`Storage instance ${instanceId}: ${reason}`, { cause });
  }
}

function initialLayout<Service extends StorageService>(
  registry: StorageRegistry<Service>,
  initial: InitialStorage,
  source?: StorageFormatKey & { readonly formatComment: string },
): StorageLayout {
  const id = nextStorageInstanceId(initial, []);
  const registration = registry.getFormat(initial) ?? source;
  if (!registration) throw new StorageOpenError(id, 'format_unavailable');
  const { type, format, formatVersion, formatComment } = registration;
  return {
    configRevision: 1,
    primaryStorageId: id,
    activeStorages: [{ id, type, format, formatVersion, formatComment, config: initial.config }],
  };
}

async function nextStartupStorage(
  target: InitialStorage,
  registration: StorageFormatRegistration,
  layout: StorageLayout,
  dataRoot: string,
): Promise<StorageInstanceConfiguration> {
  const allocated = await listPrivateDirectoryEntries(join(dataRoot, 'db', 'instances')).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    },
  );
  const id = nextStorageInstanceId(target, [
    ...allocated,
    ...layout.activeStorages.map(({ id }) => id),
    ...(layout.retiredStorages ?? []).map(({ id }) => id),
    ...(layout.storageCreations ?? []).map(({ target }) => target.id),
    ...(layout.emptyStartup ? [layout.emptyStartup.target.id] : []),
  ]);
  return { ...target, id, formatComment: registration.formatComment };
}

async function existingStartupFile<Service extends StorageService>(
  fileUpgrade: StorageFileUpgrade<Service>,
  instance: StorageInstanceConfiguration,
  context: Omit<StorageOpenContext, 'instanceId' | 'mode'>,
) {
  try {
    return await fileUpgrade.identify(instance.config, {
      ...context,
      mode: 'reopen',
      instanceId: instance.id,
    });
  } catch (error) {
    if (error instanceof MissingStorageDataError) return undefined;
    throw error;
  }
}

async function hasRetainedLegacyFile<Service extends StorageService>(
  fileUpgrade: StorageFileUpgrade<Service>,
  source: StorageInstanceConfiguration,
  instances: readonly Pick<StorageInstanceConfiguration, 'id'>[],
  context: Omit<StorageOpenContext, 'instanceId' | 'mode'>,
) {
  if (await existingStartupFile(fileUpgrade, source, context).catch(() => undefined)) return true;
  // Previous installations may also have called the default v1 slot standard-sqlite-v1-001.
  // This probe is only evidence for the skipped-copy log and never selects an import source.
  const defaultId = nextStorageInstanceId(fileUpgrade.source, []);
  if (
    source.id !== 'standard-sqlite-v1-001' ||
    Object.keys(source.config).length !== 0 ||
    instances.some(({ id }) => id === defaultId)
  )
    return false;
  return !!(await existingStartupFile(fileUpgrade, { ...source, id: defaultId }, context).catch(
    () => undefined,
  ));
}

async function reserveEmptyStartup(
  mutate: StoragePublicationQueue,
  layout: StorageLayout,
  initial: InitialStorage,
  registration: StorageFormatRegistration,
  dataRoot: string,
) {
  if (layout.emptyStartup) return layout;
  const reservation: EmptyStorageStartup = {
    operationId: randomUUID(),
    expectedRevision: layout.configRevision,
    sourceId: layout.primaryStorageId,
    target: await nextStartupStorage(initial, registration, layout, dataRoot),
  };
  return mutate(async (current) => {
    if (!current || current.configRevision !== layout.configRevision)
      throw new Error('storage_config_revision_conflict');
    const next: StorageLayout = {
      ...current,
      configRevision: current.configRevision + 1,
      emptyStartup: reservation,
      // An outstanding copy of the former primary must not complete after this cutover.
      ...(current.storageCreations && {
        storageCreations: current.storageCreations.map((creation) =>
          creation.state === 'pending' || creation.state === 'running'
            ? {
                ...creation,
                state: 'failed',
                phase: creation.state === 'running' ? creation.phase : 'copying',
                error: 'storage_creation_source_changed',
              }
            : creation,
        ),
      }),
    };
    return { value: next, next };
  });
}

async function queueStartupFileUpgrade(
  mutate: StorageCreationMutation,
  layout: StorageLayout,
  initial: InitialStorage,
  registration: StorageFormatRegistration,
  source: StorageMigrationIdentity,
  dataRoot: string,
) {
  const pending = layout.storageCreations?.find(
    ({ state }) => state === 'pending' || state === 'running',
  );
  if (pending && (!pending.automaticFileUpgrade || pending.state === 'pending'))
    return { layout, operationId: pending.automaticFileUpgrade ? pending.operationId : undefined };
  if (!source.fileKey || !canReplaceStorageSource(layout, layout.primaryStorageId, true))
    throw new Error('storage_creation_source_changed');
  const previous =
    pending ??
    layout.storageCreations?.find(
      ({ automaticFileUpgrade, state, sourceId }) =>
        automaticFileUpgrade && state === 'failed' && sourceId === layout.primaryStorageId,
    );
  if (previous && !storageMigrationIdentityMatches(previous.sourceIdentity, source))
    throw new Error('storage_creation_source_changed');
  const record: StorageCreationRecord = {
    operationId: previous?.operationId ?? randomUUID(),
    expectedRevision: layout.configRevision,
    sourceId: layout.primaryStorageId,
    sourceIdentity: source,
    target: previous?.target ?? (await nextStartupStorage(initial, registration, layout, dataRoot)),
    state: 'pending',
    method: 'physical',
    verifyData: true,
    makePrimary: true,
    sourceRetirementId: previous?.sourceRetirementId ?? randomUUID(),
    automaticFileUpgrade: true,
  };
  const next = await mutate(async (current) => {
    if (!current || current.configRevision !== layout.configRevision)
      throw new Error('storage_config_revision_conflict');
    const next: StorageLayout = previous
      ? replaceCreation(current, record)
      : {
          ...current,
          configRevision: current.configRevision + 1,
          storageCreations: [...(current.storageCreations ?? []), record],
        };
    return { value: next, next };
  });
  return { layout: next, operationId: record.operationId };
}

async function openStorageInstance<Service extends StorageService>(
  registry: StorageRegistry<Service>,
  instance: StorageInstanceConfiguration,
  context: Omit<StorageOpenContext, 'instanceId'>,
  identities: Map<string, StorageMigrationIdentity>,
  managedOperationId?: string,
): Promise<StorageBackend<Service>> {
  const registration = registry.getFormat(instance);
  if (!registration) throw new StorageOpenError(instance.id, 'format_unavailable');
  let config: StorageConnectionConfig;
  try {
    config = registration.configSchema.parse(structuredClone(instance.config));
  } catch (error) {
    throw new StorageOpenError(instance.id, 'invalid_config', error);
  }
  const expectedIdentity = identities.get(instance.id);
  let factoryContext: StorageOpenContext = {
    ...context,
    instanceId: instance.id,
    ...(expectedIdentity ? { expectedIdentity } : {}),
  };
  try {
    if (context.mode === 'reopen' && (registration.identify || expectedIdentity)) {
      const actual = await registration.identify?.(config, factoryContext);
      if (
        !actual ||
        (expectedIdentity && !storageMigrationIdentityMatches(expectedIdentity, actual)) ||
        [...identities].some(
          ([id, identity]) => id !== instance.id && storageMigrationAliases(identity, actual),
        )
      )
        throw new StorageOpenError(instance.id, 'identity_changed');
      identities.set(instance.id, actual);
      factoryContext = { ...factoryContext, expectedIdentity: actual };
    }
    if (managedOperationId) {
      if (registration.provisionManaged)
        return await registration.provisionManaged(config, {
          ...factoryContext,
          managedOperationId,
        });
      if (registration.type !== 'auxiliary' || registration.identify)
        throw new Error('storage_managed_format_unavailable');
    }
    return await registration.create(config, factoryContext);
  } catch (error) {
    if (error instanceof StorageOpenError) throw error;
    if (error instanceof MissingStorageDataError)
      throw new StorageOpenError(instance.id, 'missing_data', error);
    if (error instanceof Error && error.message === 'storage_database_identity_changed')
      throw new StorageOpenError(instance.id, 'identity_changed', error);
    throw new StorageOpenError(instance.id, 'open_failed', error);
  }
}

function createStorageShutdown<Service extends StorageService>(
  backends: Map<string, StorageBackend<Service>>,
  releaseOwner: (() => Promise<void>) | undefined,
): () => Promise<void> {
  let closing: Promise<void> | undefined;
  return () => {
    closing ??= (async () => {
      const results = await Promise.allSettled(
        Array.from(backends, async ([id, backend]) => {
          await backend.close();
          backends.delete(id);
        }),
      );
      const errors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (errors.length) throw new AggregateError(errors, 'Could not close all storage instances');
      await releaseOwner?.();
    })().catch((error: unknown) => {
      closing = undefined;
      throw error;
    });
    return closing;
  };
}

async function configureSynchronousStorage(
  layout: StorageLayout,
  backends: ReadonlyMap<string, StorageBackend>,
  primaryId = layout.primaryStorageId,
): Promise<void> {
  const members = layout.synchronousStorageIds;
  if (!members) return;
  const primary = backends.get(primaryId)?.synchronousWrites;
  const peers = members
    .filter((id) => id !== primaryId)
    .map((id) => backends.get(id)?.synchronousWrites);
  if (!members.includes(primaryId) || !primary || peers.some((peer) => !peer))
    throw new Error('storage_synchronous_member_unavailable');
  const targets = peers.filter((peer) => peer !== undefined);
  if (targets.some((target) => target.acceptsWritesFrom?.(primary) === false))
    throw new Error('storage_synchronous_incompatible_formats');
  for (const target of targets) await target.configure({ role: 'peer' });
  await primary.configure({ role: 'primary', targets });
}

export class StorageManager<Service extends StorageService = StorageService> {
  readonly storage: Service;
  readonly layout: StorageLayoutStore;
  #snapshot: StorageManagerSnapshot;
  readonly #router: StorageRouter<Service> | undefined;
  readonly #backends: Map<string, StorageBackend<Service>>;
  readonly #shutdown: () => Promise<void>;
  readonly #exclusive: boolean;
  readonly #queuePublication: StoragePublicationQueue;
  readonly #retireLayout: StorageRetirementMutation;
  readonly #cleanupLayout: StorageCleanupMutation;
  readonly #retired = new Set<string>();
  readonly #identifyForReopen: (
    instance: StorageInstanceConfiguration,
  ) => Promise<StorageMigrationIdentity | undefined>;
  #commandTail = Promise.resolve();
  #replication?: StorageReplicationCoordinator;
  #closing: Promise<void> | undefined;
  #stopping = false;
  #lifecycleTimer: ReturnType<typeof setTimeout> | undefined;

  private constructor(
    snapshot: StorageManagerSnapshot,
    layout: StorageLayoutStore,
    backends: Map<string, StorageBackend<Service>>,
    primary: StorageBackend<Service>,
    shutdown: () => Promise<void>,
    exclusive: boolean,
    queuePublication: StoragePublicationQueue,
    private readonly publishStorage: StoragePublicationQueue,
    retireLayout: StorageRetirementMutation,
    cleanupLayout: StorageCleanupMutation,
    identifyForReopen: (
      instance: StorageInstanceConfiguration,
    ) => Promise<StorageMigrationIdentity | undefined>,
    private readonly registry: StorageRegistry<Service>,
    private readonly factoryContext: Omit<StorageOpenContext, 'instanceId'>,
    private readonly usesImplicitStoragePath: boolean,
    private readonly supportsStorageStartup: boolean,
    private readonly mutateCreation: StorageCreationMutation,
    synchronousStorageIds?: readonly string[],
  ) {
    this.#snapshot = snapshot;
    this.layout = layout;
    this.#backends = backends;
    this.#router = synchronousStorageIds ? new StorageRouter(primary.storage) : undefined;
    this.storage = this.#router?.service ?? primary.storage;
    this.#shutdown = shutdown;
    this.#exclusive = exclusive;
    this.#queuePublication = queuePublication;
    this.#retireLayout = retireLayout;
    this.#cleanupLayout = cleanupLayout;
    this.#identifyForReopen = identifyForReopen;
  }

  static async open<Service extends StorageService>({
    registry,
    initial,
    legacyInitial,
    supportsStorageStartup = false,
    storageStartupOperationId,
    assertStartupMigrationCurrent,
    ...context
  }: StorageManagerOptions<Service>): Promise<StorageManager<Service>> {
    const dataRoot = await preparePrivateDirectory(context.dataRoot);
    const {
      layout,
      initialize,
      queue,
      publish,
      complete,
      retire,
      cleanup,
      creation,
      upgrade,
      emptyStartup,
    } = createManagedStorageLayout(dataRoot);
    const releaseOwner = context.exclusive
      ? await acquirePrivateProcessOwner(join(dataRoot, 'db', '.runtime-owners')).catch(
          (error: unknown) => {
            if (error instanceof Error && error.message === 'private_process_owner_in_use')
              throw new Error('storage_in_use', { cause: error });
            throw error;
          },
        )
      : undefined;
    const backends = new Map<string, StorageBackend<Service>>();
    const shutdown = createStorageShutdown(backends, releaseOwner);
    try {
      let current = (await layout.read()) ?? (await layout.recoverMissingLayout());
      if (!current && (await layout.hasPublishedLayout()))
        throw new Error('storage_layout_missing');
      const startupFormat = legacyInitial ? registry.getFormat(initial) : undefined;
      const fileUpgrade = startupFormat?.fileUpgrade;
      const legacyLayout =
        !current &&
        legacyInitial &&
        fileUpgrade &&
        storageFormatKey(legacyInitial) === storageFormatKey(fileUpgrade.source)
          ? initialLayout(registry, legacyInitial, fileUpgrade.source)
          : undefined;
      const legacyFile =
        legacyLayout && fileUpgrade
          ? await existingStartupFile(fileUpgrade, legacyLayout.activeStorages[0]!, {
              ...context,
              dataRoot,
            })
          : undefined;
      let selected = current ?? (legacyFile && legacyLayout) ?? initialLayout(registry, initial);
      const startupSource = selected.activeStorages.find(
        ({ id }) => id === selected.primaryStorageId,
      )!;
      const wantsFileUpgrade =
        fileUpgrade !== undefined &&
        storageFormatKey(fileUpgrade.source) === storageFormatKey(startupSource);
      const sourceRegistered = registry.getFormat(startupSource) !== undefined;
      if (wantsFileUpgrade && sourceRegistered && current?.emptyStartup && context.exclusive) {
        // The previously reserved blank target never became active. Its operation-owned files
        // stay untouched and are excluded by the next ID allocation.
        selected = current = await emptyStartup(async (latest) => {
          if (!latest || latest.configRevision !== current?.configRevision)
            throw new Error('storage_config_revision_conflict');
          const { emptyStartup: _, ...previous } = latest;
          const next = { ...previous, configRevision: latest.configRevision + 1 };
          return { value: next, next };
        });
      }
      if (wantsFileUpgrade && startupFormat && !sourceRegistered && context.exclusive) {
        if (!current) await initialize(selected);
        if (selected.pendingPublication)
          selected = await complete(selected, { state: 'rejected', reason: 'backend_unavailable' });
        const reservedLayout = await reserveEmptyStartup(
          emptyStartup,
          selected,
          initial,
          startupFormat,
          dataRoot,
        );
        const { operationId, target } = reservedLayout.emptyStartup!;
        if (
          legacyFile ||
          (await hasRetainedLegacyFile(
            fileUpgrade,
            startupSource,
            [...selected.activeStorages, ...(selected.retiredStorages ?? [])],
            { ...context, dataRoot },
          ))
        ) {
          storageLog.warn('storage.startup_migration_skipped', {
            sourceId: startupSource.id,
            targetId: target.id,
            reason: 'v1_backend_not_registered',
          });
        }
        const { backend, identity } = await provisionEmptyStartupStorage(
          startupFormat,
          { ...context, dataRoot },
          target,
          operationId,
        );
        backends.set(target.id, backend);
        selected = current = await publishReservedEmptyStartup(
          emptyStartup,
          reservedLayout,
          identity,
        );
      } else if (!current && startupFormat && !wantsFileUpgrade) {
        // On a clean install the deterministic reservation also survives a crash before db.json.
        const temporaryOwner = !context.exclusive
          ? await acquirePrivateProcessOwner(join(dataRoot, 'db', '.runtime-owners'))
          : undefined;
        try {
          const allocated = await listPrivateDirectoryEntries(
            join(dataRoot, 'db', 'instances'),
          ).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return [];
            throw error;
          });
          if (allocated.some((id) => id !== startupSource.id))
            throw new Error('storage_layout_missing');
          const operationId = 'bootstrap-' + startupSource.id;
          const { backend, identity } = await provisionEmptyStartupStorage(
            startupFormat,
            { ...context, dataRoot, exclusive: true },
            startupSource,
            operationId,
          );
          backends.set(startupSource.id, backend);
          selected = current = {
            ...selected,
            managedInstances: {
              [startupSource.id]: { operationId, ready: true, identity },
            },
          };
          await initialize(selected);
        } finally {
          await temporaryOwner?.();
        }
      }
      if ((selected.replication || selected.synchronousStorageIds) && !context.exclusive)
        throw new Error('storage_replication_requires_owner');
      const { primaryStorageId, activeStorages } = selected;
      const identities = new Map<string, StorageMigrationIdentity>();
      const identityFailures = new Set<string>();
      for (const { id } of activeStorages) {
        const identity =
          selected.legacyUpgrade?.members.find((member) => member.id === id)?.identity ??
          expectedStorageIdentity(selected, id) ??
          selected.managedInstances?.[id]?.identity;
        if (identity) identities.set(id, identity);
      }
      const factoryContext: Omit<StorageOpenContext, 'instanceId'> = {
        ...context,
        dataRoot,
        mode: current || legacyFile ? 'reopen' : 'create-or-adopt',
      };
      const primary =
        backends.get(primaryStorageId) ??
        (await openStorageInstance(
          registry,
          activeStorages.find(({ id }) => id === primaryStorageId)!,
          factoryContext,
          identities,
        ).catch((error: unknown) => {
          if (
            error instanceof StorageOpenError &&
            error.cause instanceof Error &&
            error.cause.message === 'storage_in_use'
          )
            throw new Error('storage_in_use', { cause: error });
          throw error;
        }));
      backends.set(primaryStorageId, primary);
      const instances: StorageInstanceStatus[] = [];
      for (const { config, ...description } of activeStorages) {
        if (description.id === primaryStorageId) {
          instances.push({ ...description, state: 'ready' });
          continue;
        }
        if (selected.managedInstances?.[description.id]?.ready === false) continue;
        try {
          const backend = await openStorageInstance(
            registry,
            { ...description, config },
            factoryContext,
            identities,
          );
          backends.set(description.id, backend);
          instances.push({ ...description, state: 'ready' });
        } catch (error) {
          if (!(error instanceof StorageOpenError)) throw error;
          if (error.reason === 'identity_changed') identityFailures.add(description.id);
          instances.push({ ...description, state: 'failed', reason: error.reason });
        }
      }
      let published = selected;
      if (context.exclusive && current?.pendingPublication) {
        published = await publishPendingStorage(
          async (layout, result, epoch) => {
            if (layout.pendingPublication?.synchronous && result.state === 'committed') {
              try {
                await configureSynchronousStorage(
                  layout,
                  backends,
                  layout.pendingPublication.targetId,
                );
              } catch {
                return complete(layout, { state: 'rejected', reason: 'verification_failed' });
              }
            }
            return complete(layout, result, epoch);
          },
          current,
          backends,
          identityFailures,
        );
      } else if (current) {
        // Keep SQLite startup work outside the short config lock.
        await layout.transact(async (latest) => {
          if (latest?.configRevision !== current.configRevision)
            throw new Error('storage_config_revision_conflict');
          return { value: undefined };
        });
      } else {
        await initialize(selected);
      }
      if (
        context.exclusive &&
        (published.legacyUpgrade ||
          ((supportsStorageStartup || wantsFileUpgrade) && !selected.pendingPublication))
      )
        published = await upgradeLegacyStorage(
          published,
          backends,
          upgrade,
          context.reportStartupMigration,
          assertStartupMigrationCurrent,
        );
      let selectedOperation = storageStartupOperationId;
      if (context.exclusive && fileUpgrade && startupFormat && !selectedOperation) {
        const source = published.activeStorages.find(
          ({ id }) => id === published.primaryStorageId,
        )!;
        if (
          storageFormatKey(source) === storageFormatKey(fileUpgrade.source) &&
          registry.getFormat(source) &&
          !published.pendingPublication &&
          canReplaceStorageSource(published, source.id, true)
        ) {
          try {
            const identity = await backends.get(source.id)?.migration?.identify();
            if (!identity) throw new Error('storage_creation_source_changed');
            const queued = await queueStartupFileUpgrade(
              creation,
              published,
              initial,
              startupFormat,
              identity,
              dataRoot,
            );
            published = queued.layout;
            selectedOperation = queued.operationId;
          } catch {
            storageLog.warn('storage.startup_upgrade_prepare_failed', { sourceId: source.id });
          }
        }
      }
      let preparedCreation = false;
      published = await applyStartupCreation({
        layout: published,
        ...(selectedOperation ? { selectedOperation } : {}),
        mutate: creation,
        backends,
        format: (target) => registry.getFormat(target),
        context: factoryContext,
        ...(assertStartupMigrationCurrent ? { assertCurrent: assertStartupMigrationCurrent } : {}),
        reopenSource: (source) =>
          openStorageInstance(registry, source, { ...factoryContext, mode: 'reopen' }, identities),
        async preparePublication(next) {
          preparedCreation = true;
          await configureSynchronousStorage(next, backends);
        },
      });
      if (preparedCreation && !published.synchronousStorageIds)
        await backends.get(published.primaryStorageId)?.synchronousWrites?.configure(null);
      if (!backends.has(published.primaryStorageId))
        throw new Error('storage_primary_backend_unavailable');
      // Close any backend removed by a previously committed startup transition.
      for (const { id } of selected.activeStorages) {
        if (published.activeStorages.some((instance) => instance.id === id)) continue;
        await backends.get(id)?.close();
        backends.delete(id);
        const index = instances.findIndex((instance) => instance.id === id);
        if (index >= 0) instances.splice(index, 1);
      }
      for (const { config, ...description } of published.activeStorages) {
        if (backends.has(description.id) && !instances.some(({ id }) => id === description.id))
          instances.push({ ...description, state: 'ready' });
      }
      await layout.markPublishedLayout();
      const publication = lastStoragePublication(published);
      const snapshot = {
        configRevision: published.configRevision,
        primaryStorageId: published.primaryStorageId,
        instances,
        ...(publication ? { publication } : {}),
      };
      const manager = new StorageManager(
        snapshot,
        layout,
        backends,
        backends.get(published.primaryStorageId)!,
        shutdown,
        context.exclusive === true,
        queue,
        publish,
        retire,
        cleanup,
        async (instance) => {
          const registration = registry.getFormat(instance);
          if (!registration?.identify) return undefined;
          const config = registration.configSchema.parse(structuredClone(instance.config));
          return registration.identify(config, {
            ...factoryContext,
            mode: 'reopen',
            instanceId: instance.id,
          });
        },
        registry,
        factoryContext,
        Object.keys((legacyInitial ?? initial).config).length === 0,
        supportsStorageStartup,
        creation,
        published.synchronousStorageIds,
      );
      await manager.#resumeReplication(published);
      if (context.exclusive) await manager.#advanceStorageLifecycle();
      const runtimeLayout = (await layout.read()) ?? published;
      await configureSynchronousStorage(runtimeLayout, backends);
      if (context.exclusive && !published.pendingPublication) {
        for (const instance of published.activeStorages) {
          if (published.managedInstances?.[instance.id]?.ready === false) {
            // A durable reservation remains available for a retry if its backend is still offline.
            await manager.#provisionManaged(instance).catch(() => {
              storageLog.warn('storage.instance_provision_pending', { instanceId: instance.id });
            });
          }
        }
      }
      manager.#armStorageLifecycle(runtimeLayout, true);
      return manager;
    } catch (error) {
      try {
        // Startup cannot return a handle on failure, so give any remaining close one retry.
        await shutdown().catch(shutdown);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Storage startup and cleanup failed');
      }
      throw error;
    }
  }

  snapshot(): StorageManagerSnapshot {
    return structuredClone(this.#snapshot);
  }

  getBackend(instanceId: string): StorageBackend<Service> | undefined {
    return this.#stopping || this.#retired.has(instanceId)
      ? undefined
      : this.#backends.get(instanceId);
  }

  /** Persist an explicit request without changing the route of the running Runtime. */
  requestPrimaryPublication(request: StoragePublicationRequest): Promise<StoragePublicationStatus> {
    if (this.#stopping) return Promise.reject(new Error('storage_closed'));
    if (!this.#exclusive) return Promise.reject(new Error('storage_publication_requires_owner'));
    if (this.#router) return Promise.reject(new Error('storage_publication_invalid_target'));
    return queueStoragePublication(
      this.#queuePublication,
      this.#snapshot.primaryStorageId,
      this.#backends,
      this.#identifyForReopen,
      request,
    );
  }

  async executeStorageCommand(input: StorageInstancesCommand): Promise<StorageInstancesResult> {
    const validated = storageInstancesCommandSchema.safeParse(input);
    if (!validated.success)
      throw new ApplicationError('invalid_request', 'Invalid storage command');
    const command = validated.data;
    if (!this.#exclusive)
      throw new ApplicationError('forbidden', 'Storage commands require exclusive ownership');
    if (this.#stopping) throw new ApplicationError('unavailable', 'Storage is closing');
    const work = this.#commandTail.then(async () => {
      if (this.#stopping) throw new Error('storage_closed');
      let restartRequired: true | undefined;
      let storageStartupOperationId: string | undefined;
      let directory: string | undefined;
      switch (command.action) {
        case 'list':
          break;
        case 'localDirectory': {
          const layout = await this.layout.read();
          directory =
            layout && (await this.#inspectLocal(layout, command.instanceId, false))?.directory;
          if (!directory)
            throw new ApplicationError('not_found', 'Storage directory is unavailable');
          break;
        }
        case 'create':
          if (this.supportsStorageStartup && command.format.type === 'standard') {
            if (await this.#queueCreation(command)) storageStartupOperationId = command.operationId;
          } else {
            if (
              command.copyMethod !== undefined ||
              command.makePrimary !== undefined ||
              command.verifyData !== undefined
            )
              throw new ApplicationError(
                'invalid_request',
                'Storage initialization is unavailable for this format or host',
              );
            await this.#createManaged(command);
          }
          break;
        case 'retryCreate':
          if (!this.supportsStorageStartup)
            throw new ApplicationError(
              'invalid_request',
              'Storage initialization is unavailable for this host',
            );
          if (await this.#retryCreation(command)) storageStartupOperationId = command.operationId;
          break;
        case 'migrate':
          await this.#startReplication(command);
          break;
        case 'requestPrimary':
          if ((await this.#requestPrimary(command)).state === 'pending') restartRequired = true;
          break;
        case 'retire': {
          const schedule = 'schedule' in command ? command.schedule : undefined;
          if (schedule || ('delayed' in command && command.delayed))
            await this.#scheduleRetirement(command, schedule);
          else await this.#retireManaged(command);
          if (schedule?.delayHours === 0) await this.#advanceStorageLifecycle();
          this.#armStorageLifecycle((await this.layout.read())!);
          break;
        }
        case 'cleanup': {
          const { operationId, targetId, expectedRevision } = command;
          await performStorageCleanup(
            this.#cleanupLayout,
            { operationId, targetId, expectedRevision },
            (layout, retired) => this.#checkCleanupAccess(layout, retired),
          );
          break;
        }
        case 'dismissCleaned':
          await dismissCleanedStorage(this.#cleanupLayout, command);
          break;
      }
      return {
        snapshot: await this.#controlSnapshot(
          command.action === 'list' && command.includeLocalDetails === true,
        ),
        ...(directory && { directory }),
        ...(restartRequired || storageStartupOperationId ? { restartRequired: true as const } : {}),
        ...(storageStartupOperationId ? { storageStartupOperationId } : {}),
      };
    });
    this.#commandTail = work.then(
      () => undefined,
      () => undefined,
    );
    return work.catch((error: unknown) => {
      throw storageControlError(error);
    });
  }

  /** Fence the selected replica until the manager's retirement layout change completes. */
  withStorageTargetRetirement<Result>(
    id: string,
    work: (leaveStaleCopy: boolean, caughtUp: boolean) => Promise<Result>,
  ): Promise<Result> {
    if (this.#stopping || !this.#exclusive)
      return Promise.reject(new Error('storage_control_requires_owner'));
    return (
      this.#replication?.withTargetRetirement(
        id,
        work,
        async () => {
          const layout = await this.layout.read();
          return layout?.activeStorages.some((instance) => instance.id === id) ?? false;
        },
        async () => this.#retirementMayLeaveStaleCopy(await this.layout.read(), id),
      ) ?? work(false, false)
    );
  }

  #retirementMayLeaveStaleCopy(layout: StorageLayout | undefined, id: string): boolean {
    const replication = layout?.replication;
    return (
      replication?.transition?.requiresBaseline?.includes(id) === true &&
      replication.targets.includes(id)
    );
  }

  async #retirementCleanupProof(
    layout: StorageLayout,
    instance: StorageInstanceConfiguration,
    operationId: string,
    caughtUp: boolean,
  ): Promise<StorageCleanupProof | undefined> {
    const cleanup = this.registry.getFormat(instance)?.cleanup;
    const managed = layout.managedInstances?.[instance.id];
    const formerPrimary =
      !managed &&
      caughtUp &&
      this.usesImplicitStoragePath &&
      instance.type === 'standard' &&
      Object.keys(instance.config).length === 0 &&
      cleanup?.allowsFormerPrimary === true &&
      (layout.replication?.targets.includes(instance.id) ||
        layout.synchronousStorageIds?.includes(instance.id));
    const expected = managed?.ready
      ? managed.identity
      : formerPrimary
        ? committedFormerPrimaryIdentity(layout, instance.id)
        : undefined;
    if (!expected?.fileKey) return undefined;
    const actual = await this.#identifyForReopen(instance).catch(() => undefined);
    if (!actual || !storageMigrationIdentityMatches(expected, actual)) return undefined;

    const identity = { ...expected, fileKey: expected.fileKey };
    const provenance = formerPrimary
      ? { formerPrimary: true as const }
      : { provisionOperationId: managed!.operationId };
    const files = await cleanup
      ?.inspect(instance.config, {
        dataRoot: this.factoryContext.dataRoot,
        instanceId: instance.id,
        operationId,
        ...provenance,
        expectedIdentity: identity,
        protectedIdentities: [],
      })
      .catch(() => undefined);
    if (formerPrimary && !files?.some(({ fileKey }) => fileKey === identity.fileKey))
      return undefined;
    return { config: instance.config, identity, ...provenance, ...(files ? { files } : {}) };
  }

  async #scheduleRetirement(
    command: StorageRetireCommand,
    schedule?: StorageRetirementSchedule,
  ): Promise<void> {
    const { delayHours, retainHours } = schedule ?? defaultStorageRetirementSchedule;
    await this.#retireLayout(async (layout) => {
      if (!layout) throw new Error('storage_layout_missing');
      const previous = layout.scheduledRetirements?.find(
        ({ operationId }) => operationId === command.operationId,
      );
      const retired = layout.retiredStorages?.find(
        ({ operationId }) => operationId === command.operationId,
      );
      if (previous || retired) {
        if (
          (previous?.targetId ?? retired?.id) !== command.targetId ||
          (previous?.expectedRevision ?? retired?.scheduledFromRevision) !==
            command.expectedRevision ||
          !isDeepStrictEqual(
            previous?.schedule ?? retired?.schedule ?? defaultStorageRetirementSchedule,
            schedule ?? defaultStorageRetirementSchedule,
          )
        )
          throw new Error('storage_control_operation_conflict');
        return { value: undefined };
      }
      storageRetirementTarget(layout, this.#snapshot.primaryStorageId, command);
      if (layout.cleanupOperations?.some(({ operationId }) => operationId === command.operationId))
        throw new Error('storage_control_operation_conflict');
      const retireAt = Date.now() + delayHours * storageLifecycleHourMs;
      const cleanupAt = retireAt + retainHours * storageLifecycleHourMs;
      if (!Number.isFinite(new Date(cleanupAt).getTime()))
        throw new ApplicationError('invalid_request', 'Invalid retirement schedule');
      return {
        value: undefined,
        next: {
          ...layout,
          configRevision: layout.configRevision + 1,
          scheduledRetirements: [
            ...(layout.scheduledRetirements ?? []),
            {
              targetId: command.targetId,
              operationId: command.operationId,
              expectedRevision: command.expectedRevision,
              retireAt,
              ...(schedule && { schedule }),
            },
          ],
        },
      };
    });
  }

  #armStorageLifecycle(layout: StorageLayout, retryDue = false): void {
    clearTimeout(this.#lifecycleTimer);
    if (this.#stopping || !this.#exclusive) return;
    const now = Date.now();
    const deadlines = (layout.scheduledRetirements ?? []).flatMap(({ retireAt, targetId }) =>
      retireAt === null || targetId === layout.pendingPublication?.targetId ? [] : [retireAt],
    );
    for (const retired of layout.retiredStorages ?? []) {
      if (
        retired.scheduledFromRevision !== undefined &&
        retired.cleanupNotBefore !== undefined &&
        (retired.cleanupProof || this.#backends.has(retired.id)) &&
        !layout.cleanupOperations?.some(
          ({ targetId, state }) => targetId === retired.id && state === 'done',
        )
      )
        deadlines.push(this.#backends.has(retired.id) ? now : retired.cleanupNotBefore);
    }
    if (!deadlines.length) return;
    const delay = Math.min(...deadlines) - now;
    this.#lifecycleTimer = setTimeout(
      () => {
        const work = this.#commandTail.then(async () => {
          if (!this.#stopping) await this.#advanceStorageLifecycle();
          const current = await this.layout.read();
          if (current) this.#armStorageLifecycle(current, true);
        });
        this.#commandTail = work.catch(() => {
          storageLog.warn('storage.lifecycle_refresh_failed');
          this.#armStorageLifecycle(layout, true);
        });
      },
      Math.min(
        2_147_483_647,
        delay <= 0 && retryDue ? storageLifecycleRetryMs : Math.max(0, delay),
      ),
    );
    this.#lifecycleTimer.unref();
  }

  async #advanceStorageLifecycle(): Promise<void> {
    let layout = await this.layout.read();
    if (!layout) return;
    for (const entry of layout.scheduledRetirements ?? []) {
      if (this.#stopping) return;
      if (
        entry.retireAt === null ||
        entry.retireAt > Date.now() ||
        entry.targetId === layout.pendingPublication?.targetId
      )
        continue;
      const request = { ...entry, expectedRevision: layout.configRevision };
      await this.#retireManaged(request).catch(() => {
        storageLog.warn('storage.scheduled_retirement_pending', { instanceId: entry.targetId });
      });
      layout = (await this.layout.read())!;
    }
    for (const retired of layout.retiredStorages ?? []) {
      if (this.#stopping) return;
      if (retired.scheduledFromRevision === undefined || retired.cleanupNotBefore === undefined)
        continue;
      try {
        if (this.#backends.has(retired.id)) {
          await this.#retireManaged({
            targetId: retired.id,
            operationId: retired.operationId,
            expectedRevision: retired.expectedRevision,
          });
        }
        if (
          retired.cleanupNotBefore > Date.now() ||
          !retired.cleanupProof ||
          !storageCleanupTargetAvailable(layout, retired.id)
        )
          continue;
        const previous = layout.cleanupOperations?.find(({ targetId }) => targetId === retired.id);
        if (previous?.state === 'done') continue;
        await performStorageCleanup(
          this.#cleanupLayout,
          {
            targetId: retired.id,
            operationId: previous?.operationId ?? randomUUID(),
            expectedRevision: previous?.expectedRevision ?? layout.configRevision,
          },
          (current, record) => this.#checkCleanupAccess(current, record),
        );
      } catch {
        storageLog.warn('storage.scheduled_cleanup_pending', { instanceId: retired.id });
      }
      layout = (await this.layout.read())!;
    }
  }

  async #retireManaged(command: StorageRetirementRequest): Promise<void> {
    const layout = await this.layout.read();
    if (!layout) throw new Error('storage_layout_missing');
    if (!storageRetirementReplay(layout, command)) {
      const primaryId = this.#snapshot.primaryStorageId;
      storageRetirementTarget(layout, primaryId, command);
      const persist = (leaveStaleCopy: boolean, caughtUp: boolean) =>
        persistStorageRetirement(
          this.layout,
          this.#retireLayout,
          primaryId,
          command,
          (current, instance) => {
            // An explicitly abandoned replica cannot authorize destructive cleanup.
            return leaveStaleCopy
              ? Promise.resolve(undefined)
              : this.#retirementCleanupProof(current, instance, command.operationId, caughtUp);
          },
        );
      if (layout.synchronousStorageIds?.includes(command.targetId))
        await this.#retireSynchronous(layout, command, () => persist(false, true));
      else await this.withStorageTargetRetirement(command.targetId, persist);
    }
    const id = command.targetId;
    this.#retired.add(id);
    this.#replication?.forgetRetiredTarget(id);
    // A failed close retains the owned handle for a repeated command or Runtime shutdown.
    const backend = this.#backends.get(id);
    if (!backend) return;
    await backend.close();
    this.#backends.delete(id);
  }

  async #retireSynchronous(
    layout: StorageLayout,
    command: StorageRetirementRequest,
    persist: () => Promise<RetiredStorageRecord>,
  ): Promise<void> {
    const router = this.#router;
    if (!router || !layout.synchronousStorageIds)
      throw new Error('storage_synchronous_member_unavailable');
    const remaining = layout.synchronousStorageIds.filter((id) => id !== command.targetId);
    await router.pause(async () => {
      try {
        await configureSynchronousStorage(
          { ...layout, synchronousStorageIds: remaining },
          this.#backends,
        );
        await persist();
      } catch (failure) {
        try {
          // Replacing the layout can succeed before sealing its recovery record fails.
          // Restore the topology from the persisted write set, under the same route fence.
          const current = await this.layout.read();
          if (
            current?.primaryStorageId !== layout.primaryStorageId ||
            !current.synchronousStorageIds
          )
            throw new Error('storage_primary_route_changed');
          await configureSynchronousStorage(current, this.#backends);
          if (storageRetirementReplay(current, command)) return;
        } catch (restore) {
          router.stop();
          throw new AggregateError(
            [failure, restore],
            'storage_synchronous_retirement_restore_failed',
          );
        }
        throw failure;
      }
    });
  }

  async #checkCleanupAccess(layout: StorageLayout, retired: RetiredStorageRecord) {
    const registration = this.registry.getFormat(retired);
    const proof = retired.cleanupProof;
    if (
      !proof ||
      !registration?.managedConfigSchema ||
      !registration.cleanup ||
      layout.primaryStorageId !== this.#snapshot.primaryStorageId ||
      this.#backends.has(retired.id)
    )
      throw new Error('storage_cleanup_target_unavailable');
    if (proof.formerPrimary) {
      const committed = committedFormerPrimaryIdentity(layout, retired.id);
      if (
        !this.usesImplicitStoragePath ||
        registration.cleanup.allowsFormerPrimary !== true ||
        !committed ||
        !storageMigrationIdentityMatches(committed, proof.identity)
      )
        throw new Error('storage_cleanup_target_unavailable');
    }
    const protectedIdentities: StorageMigrationIdentity[] = [];
    for (const instance of layout.activeStorages) {
      const managed = layout.managedInstances?.[instance.id];
      const identities = [managed?.identity, expectedStorageIdentity(layout, instance.id)];
      try {
        const actual = await this.#identifyForReopen(instance);
        if (!actual) throw new Error('storage_cleanup_target_unavailable');
        identities.push(actual);
      } catch (error) {
        if (!(error instanceof MissingStorageDataError && managed?.ready === false)) throw error;
      }
      for (const identity of identities) {
        if (!identity) continue;
        if (storageMigrationAliases(identity, proof.identity))
          throw new Error('storage_cleanup_target_unavailable');
        protectedIdentities.push(identity);
      }
    }
    return {
      capability: registration.cleanup,
      context: {
        dataRoot: this.factoryContext.dataRoot,
        protectedIdentities,
        ...(proof.formerPrimary ? { formerPrimary: proof.formerPrimary } : {}),
      },
    };
  }

  async #retiredControlRow(
    layout: StorageLayout,
    retired: RetiredStorageRecord,
  ): Promise<StorageInstancesSnapshot['instances'][number]> {
    const { id, type, format, formatVersion, cleanupProof } = retired;
    const previous = layout.cleanupOperations?.find(({ targetId }) => targetId === id);
    const cleanupAt = retired.cleanupNotBefore;
    const lifecycle =
      previous?.state === 'done'
        ? { state: 'cleaned' as const }
        : cleanupAt
          ? {
              state: cleanupAt > Date.now() ? ('retained' as const) : ('cleanup_blocked' as const),
              cleanupAt,
            }
          : undefined;
    const row = {
      id,
      type,
      format,
      formatVersion,
      state: 'retired' as const,
      actions: [],
      ...(lifecycle && { lifecycle }),
    };
    if (previous?.state === 'done') return { ...row, actions: ['dismissCleaned'] };
    if (!cleanupProof || !storageCleanupTargetAvailable(layout, id)) return row;
    try {
      const { capability, context } = await this.#checkCleanupAccess(layout, retired);
      if (!previous)
        await inspectRetiredStorage(retired, capability, {
          ...context,
          instanceId: id,
          operationId: retired.operationId,
          ...(cleanupProof.provisionOperationId
            ? { provisionOperationId: cleanupProof.provisionOperationId }
            : {}),
          expectedIdentity: cleanupProof.identity,
        });
    } catch {
      return row;
    }
    return {
      ...row,
      actions: ['cleanup'],
      ...(cleanupAt && { lifecycle: { state: 'cleanup_pending', cleanupAt } }),
      ...(previous
        ? {
            cleanupOperation: {
              operationId: previous.operationId,
              expectedRevision: previous.expectedRevision,
            },
          }
        : {}),
    };
  }

  async #inspectLocal(layout: StorageLayout, id: string, includeUsage: boolean) {
    const active = layout.activeStorages.find((instance) => instance.id === id);
    const retired = layout.retiredStorages?.find((instance) => instance.id === id);
    const instance = active ?? retired;
    if (
      !instance ||
      layout.cleanupOperations?.some(({ targetId, state }) => targetId === id && state === 'done')
    )
      return;
    const config = active?.config ?? retired?.cleanupProof?.config;
    const expectedIdentity = active
      ? expectedStorageIdentity(layout, id)
      : retired?.cleanupProof?.identity;
    const inspector = this.registry.findLocalInspector(instance);
    if (!config || !inspector) return;
    const openBackend = active ? this.#backends.get(id) : undefined;
    const result = await inspector(
      config,
      {
        ...this.factoryContext,
        instanceId: id,
        mode: 'reopen',
        ...(expectedIdentity && { expectedIdentity }),
      },
      includeUsage && !openBackend?.inspectUsage,
    ).catch(() => undefined);
    if (!result || !includeUsage || !openBackend?.inspectUsage) return result;
    const usage = await openBackend.inspectUsage().catch(() => undefined);
    return { ...result, ...(usage && { usage }) };
  }

  async #controlSnapshot(includeLocalDetails = false): Promise<StorageInstancesSnapshot> {
    const layout = await this.layout.read();
    if (!layout || layout.primaryStorageId !== this.#snapshot.primaryStorageId)
      throw new Error('storage_primary_route_changed');
    const progress = await this.#replication?.status();
    const primary = layout.activeStorages.find(({ id }) => id === layout.primaryStorageId)!;
    const creationInFlight = layout.storageCreations?.some(
      ({ state }) => state === 'pending' || state === 'running',
    );
    const legacyStandardTargets = hasLegacyStandardTargets(layout);
    const dismissed = new Set(
      layout.cleanupOperations?.flatMap((entry) =>
        entry.state === 'done' && entry.dismissal ? [entry.targetId] : [],
      ),
    );
    const snapshot: StorageInstancesSnapshot = {
      configRevision: layout.configRevision,
      primaryStorageId: layout.primaryStorageId,
      formats: this.registry
        .listManagedFormats(this.supportsStorageStartup)
        .filter(
          (format) =>
            !this.supportsStorageStartup ||
            format.type === 'auxiliary' ||
            (!legacyStandardTargets &&
              this.registry.getFormat(format)?.canCopyManagedFrom?.(primary, 'logical') &&
              (!this.registry.getFormat(format)?.managedCopyReplacesSource?.(primary, 'logical') ||
                canReplaceStorageSource(layout, primary.id))),
        )
        .map((format) => ({
          ...format,
          ...(format.type === 'standard' && layout.replication && { makePrimaryAvailable: false }),
          ...(this.registry.getFormat(format)?.managedCopyReplacesSource?.(primary, 'logical') && {
            makePrimaryRequired: true,
          }),
          ...(this.supportsStorageStartup &&
            format.type === 'standard' &&
            storageFormatKey(format) === storageFormatKey(primary) &&
            this.registry.getFormat(format)?.canCopyManagedFrom?.(primary, 'physical') && {
              physicalCopyAvailable: true,
            }),
        })),
      instances: [
        ...layout.activeStorages.map<StorageInstancesSnapshot['instances'][number]>(
          ({ id, type, format, formatVersion }) => {
            const current = progress?.get(id);
            const backend = this.#backends.get(id);
            const state = backend
              ? 'ready'
              : layout.managedInstances?.[id]?.ready === false
                ? 'pending'
                : 'failed';
            const enrolled = layout.replication?.targets.includes(id);
            const synchronous = layout.synchronousStorageIds?.includes(id);
            const retirement = layout.scheduledRetirements?.find(({ targetId }) => targetId === id);
            const onlinePrimaryAvailable =
              (!retirement || isMigrationRetirement(layout.storageCreations, retirement)) &&
              id !== layout.primaryStorageId &&
              !!this.#router &&
              !!synchronous &&
              !!backend?.synchronousWrites &&
              !layout.replication;
            const actions: StorageInstanceAction[] = [];
            if (!layout.pendingPublication && !creationInFlight && id !== layout.primaryStorageId) {
              if (
                !retirement &&
                backend &&
                !enrolled &&
                !synchronous &&
                (type === 'standard'
                  ? !this.supportsStorageStartup && backend.migration && backend.replication
                  : backend.auxiliary)
              )
                actions.push('migrate');
              if (
                (!retirement && current === 'caught_up' && type === 'standard') ||
                onlinePrimaryAvailable
              )
                actions.push('requestPrimary');
              if (
                !retirement &&
                ((synchronous && this.#router && backend) ||
                  (!synchronous &&
                    (!enrolled ||
                      current === 'caught_up' ||
                      ((!backend || current === 'failed') &&
                        this.#retirementMayLeaveStaleCopy(layout, id)))))
              )
                actions.push('retire');
            }
            return {
              id,
              type,
              format,
              formatVersion,
              state,
              actions,
              ...(onlinePrimaryAvailable && { onlinePrimaryAvailable: true }),
              ...(current ? { progress: current } : {}),
              ...(retirement &&
                retirement.retireAt !== null && {
                  lifecycle: {
                    state: 'scheduled',
                    retireAt: retirement.retireAt,
                    cleanupAt:
                      retirement.retireAt +
                      (retirement.schedule ?? defaultStorageRetirementSchedule).retainHours *
                        storageLifecycleHourMs,
                    writing: !!synchronous || !!enrolled,
                  },
                }),
            };
          },
        ),
        ...(layout.storageCreations ?? []).flatMap<StorageInstancesSnapshot['instances'][number]>(
          (entry) => {
            if (entry.state === 'completed') return [];
            const { id, type, format, formatVersion } = entry.target;
            return [
              {
                id,
                type,
                format,
                formatVersion,
                state: entry.state === 'failed' ? 'failed' : 'pending',
                actions:
                  this.supportsStorageStartup &&
                  !layout.pendingPublication &&
                  layout.primaryStorageId === entry.sourceId &&
                  (!entry.sourceRetirementId || canReplaceStorageSource(layout, entry.sourceId)) &&
                  (entry.state === 'pending' ||
                    (entry.state === 'failed' && !creationInFlight && !legacyStandardTargets))
                    ? ['retryCreate']
                    : [],
                creation: {
                  operationId: entry.operationId,
                  state: entry.state,
                  ...('phase' in entry ? { phase: entry.phase } : {}),
                  ...('error' in entry ? { error: entry.error } : {}),
                },
              },
            ];
          },
        ),
        ...(await Promise.all(
          (layout.retiredStorages ?? [])
            .filter(({ id }) => !dismissed.has(id))
            .map((retired) => this.#retiredControlRow(layout, retired)),
        )),
      ],
      ...(lastStoragePublication(layout) ? { publication: lastStoragePublication(layout)! } : {}),
    };
    if (!includeLocalDetails) return snapshot;
    return {
      ...snapshot,
      instances: await Promise.all(
        snapshot.instances.map(async (instance) => {
          if (instance.lifecycle?.state === 'cleaned')
            return { ...instance, local: { usage: { databases: 0, tables: 0, bytes: 0 } } };
          const result = await this.#inspectLocal(layout, instance.id, true);
          return result
            ? { ...instance, local: { ...(result.usage && { usage: result.usage }) } }
            : instance;
        }),
      ),
    };
  }

  #commandRecord(layout: StorageLayout, command: StorageCreateCommand | StorageTargetCommand) {
    if (
      layout.pendingPublication?.operationId === command.operationId ||
      layout.publications?.some(({ request }) => request.operationId === command.operationId) ||
      layout.retiredStorages?.some(({ operationId }) => operationId === command.operationId) ||
      layout.scheduledRetirements?.some(({ operationId }) => operationId === command.operationId) ||
      layout.storageCreations?.some(({ operationId }) => operationId === command.operationId) ||
      layout.cleanupOperations?.some(({ operationId }) => operationId === command.operationId)
    )
      throw new Error('storage_control_operation_conflict');
    const previous = layout.storageCommands?.find(
      ({ operationId }) => operationId === command.operationId,
    );
    if (
      previous &&
      (previous.action !== command.action ||
        previous.expectedRevision !== command.expectedRevision ||
        ('targetId' in command && previous.targetId !== command.targetId))
    )
      throw new Error('storage_control_operation_conflict');
    return previous;
  }

  #assertControlRevision(layout: StorageLayout, expectedRevision: number): void {
    if (layout.configRevision !== expectedRevision)
      throw new Error('storage_config_revision_conflict');
    if (layout.primaryStorageId !== this.#snapshot.primaryStorageId)
      throw new Error('storage_primary_route_changed');
    if (layout.pendingPublication) throw new Error('storage_publication_pending');
  }

  async #queueCreation(command: StorageCreateCommand): Promise<boolean> {
    const registration = this.registry.getFormat(command.format);
    if (!registration?.managedConfigSchema || !registration.provisionManagedCopy)
      throw new Error('storage_managed_format_unavailable');
    let config: StorageConnectionConfig;
    try {
      config = registration.configSchema.parse(
        registration.managedConfigSchema.parse(command.config),
      );
    } catch {
      throw new ApplicationError('invalid_request', 'Invalid managed storage configuration');
    }
    const method = command.copyMethod ?? 'logical';
    const verifyData = command.verifyData ?? false;
    const makePrimary = command.makePrimary ?? false;
    return this.mutateCreation(async (layout) => {
      if (!layout) throw new Error('storage_layout_missing');
      const previous = layout.storageCreations?.find(
        ({ operationId }) => operationId === command.operationId,
      );
      if (previous) {
        if (
          previous.expectedRevision !== command.expectedRevision ||
          method !== previous.method ||
          makePrimary !== previous.makePrimary ||
          verifyData !== previous.verifyData ||
          storageFormatKey(command.format) !== storageFormatKey(previous.target) ||
          !isDeepStrictEqual(config, previous.target.config)
        )
          throw new Error('storage_control_operation_conflict');
        return { value: previous.state === 'pending' };
      }
      if (this.#commandRecord(layout, command))
        throw new Error('storage_control_operation_conflict');
      this.#assertControlRevision(layout, command.expectedRevision);
      if (layout.storageCreations?.some(({ state }) => state === 'pending' || state === 'running'))
        throw new Error('storage_creation_pending');
      const source = layout.activeStorages.find(({ id }) => id === layout.primaryStorageId)!;
      const replacesSource = registration.managedCopyReplacesSource?.(source, method) ?? false;
      if (
        replacesSource &&
        (method !== 'logical' || !makePrimary || !canReplaceStorageSource(layout, source.id))
      )
        throw new ApplicationError(
          'invalid_request',
          'Replacing storage requires making it primary with one active standard instance',
        );
      if (
        !registration.canCopyManagedFrom?.(source, method) ||
        (method === 'physical' && storageFormatKey(source) !== storageFormatKey(command.format)) ||
        hasLegacyStandardTargets(layout) ||
        (makePrimary && layout.replication)
      )
        throw new ApplicationError(
          'invalid_request',
          'Requested storage initialization is unsupported',
        );
      const migration = this.#backends.get(source.id)?.migration;
      if (!migration) throw new Error('storage_creation_source_changed');
      const sourceIdentity = await migration.identify();
      if (replacesSource && !sourceIdentity.fileKey)
        throw new Error('storage_creation_source_changed');
      const id = nextStorageInstanceId(command.format, [
        ...layout.activeStorages.map((entry) => entry.id),
        ...Object.keys(layout.managedInstances ?? {}),
        ...(layout.retiredStorages?.map((entry) => entry.id) ?? []),
        ...(layout.storageCreations?.map(({ target }) => target.id) ?? []),
        ...(layout.publications?.flatMap(({ request }) => [request.sourceId, request.targetId]) ??
          []),
      ]);
      if (registration.identify) {
        const occupied = await registration
          .identify(config, {
            ...this.factoryContext,
            instanceId: id,
            mode: 'reopen',
          })
          .catch((error: unknown) => {
            if (!(error instanceof MissingStorageDataError)) throw error;
            return undefined;
          });
        if (occupied) throw new Error('storage_managed_instance_path_exists');
      }
      const creation: StorageCreationRecord = {
        state: 'pending',
        operationId: command.operationId,
        expectedRevision: command.expectedRevision,
        sourceId: source.id,
        sourceIdentity,
        target: { ...command.format, formatComment: registration.formatComment, id, config },
        method,
        verifyData,
        makePrimary,
        ...(replacesSource && { sourceRetirementId: randomUUID() }),
      };
      return {
        value: true,
        next: {
          ...layout,
          configRevision: layout.configRevision + 1,
          storageCreations: [...(layout.storageCreations ?? []), creation],
        },
      };
    });
  }

  async #retryCreation(command: StorageTargetCommand): Promise<boolean> {
    return this.mutateCreation(async (layout) => {
      if (!layout) throw new Error('storage_layout_missing');
      const creation = layout.storageCreations?.find(
        ({ operationId }) => operationId === command.operationId,
      );
      if (!creation || creation.target.id !== command.targetId)
        throw new Error('storage_control_operation_conflict');
      if (creation.state === 'completed' || creation.state === 'running') return { value: false };
      if (creation.state === 'pending') return { value: true };
      this.#assertControlRevision(layout, command.expectedRevision);
      if (layout.storageCreations?.some(({ state }) => state === 'pending' || state === 'running'))
        throw new Error('storage_creation_pending');
      const source = this.#backends.get(creation.sourceId)?.migration;
      if (
        layout.primaryStorageId !== creation.sourceId ||
        (creation.sourceRetirementId && !canReplaceStorageSource(layout, creation.sourceId)) ||
        hasLegacyStandardTargets(layout) ||
        !source ||
        !storageMigrationIdentityMatches(creation.sourceIdentity, await source.identify())
      )
        throw new Error('storage_creation_source_changed');
      const { phase: _phase, error: _error, ...settings } = creation;
      return { value: true, next: replaceCreation(layout, { ...settings, state: 'pending' }) };
    });
  }

  async #createManaged(command: StorageCreateCommand): Promise<void> {
    const registration = this.registry.getFormat(command.format);
    if (
      !registration?.managedConfigSchema ||
      (!registration.provisionManaged &&
        (registration.type !== 'auxiliary' || registration.identify))
    )
      throw new Error('storage_managed_format_unavailable');
    let config: StorageConnectionConfig;
    try {
      config = registration.configSchema.parse(
        registration.managedConfigSchema.parse(command.config),
      );
    } catch {
      throw new ApplicationError('invalid_request', 'Invalid managed storage configuration');
    }
    const instance = await this.layout.transact(async (layout) => {
      if (!layout) throw new Error('storage_layout_missing');
      const previous = this.#commandRecord(layout, command);
      if (previous) {
        const instance = layout.activeStorages.find(({ id }) => id === previous.targetId);
        if (
          instance &&
          (storageFormatKey(instance) !== storageFormatKey(command.format) ||
            !isDeepStrictEqual(instance.config, config))
        )
          throw new Error('storage_control_operation_conflict');
        return { value: instance };
      }
      this.#assertControlRevision(layout, command.expectedRevision);
      const id = nextStorageInstanceId(command.format, [
        ...layout.activeStorages.map((entry) => entry.id),
        ...Object.keys(layout.managedInstances ?? {}),
        ...(layout.retiredStorages?.map(({ id }) => id) ?? []),
        ...(layout.storageCreations?.map(({ target }) => target.id) ?? []),
        ...(layout.publications?.flatMap(({ request }) => [request.sourceId, request.targetId]) ??
          []),
      ]);
      const created: StorageInstanceConfiguration = {
        ...command.format,
        id,
        formatComment: registration.formatComment,
        config,
      };
      if (registration.identify) {
        let existing: StorageMigrationIdentity | undefined;
        try {
          existing = await registration.identify(config, {
            ...this.factoryContext,
            mode: 'reopen',
            instanceId: id,
          });
        } catch (error) {
          if (!(error instanceof MissingStorageDataError)) throw error;
        }
        if (existing) throw new Error('storage_managed_instance_path_exists');
      }
      return {
        value: created,
        next: {
          ...layout,
          configRevision: layout.configRevision + 1,
          activeStorages: [...layout.activeStorages, created],
          managedInstances: {
            ...layout.managedInstances,
            [id]: { operationId: command.operationId, ready: false },
          },
          storageCommands: [
            ...(layout.storageCommands ?? []),
            {
              operationId: command.operationId,
              action: 'create',
              targetId: id,
              expectedRevision: command.expectedRevision,
            },
          ],
        },
      };
    });
    if (instance) await this.#provisionManaged(instance);
  }

  async #provisionManaged(instance: StorageInstanceConfiguration): Promise<void> {
    if (this.#backends.has(instance.id)) return;
    const layout = await this.layout.read();
    const managed = layout?.managedInstances?.[instance.id];
    if (!layout || !managed || layout.pendingPublication)
      throw new Error('storage_managed_instance_unavailable');
    const identities = new Map<string, StorageMigrationIdentity>();
    for (const [id, backend] of this.#backends) {
      if (backend.migration) identities.set(id, await backend.migration.identify());
    }
    if (managed.identity) identities.set(instance.id, managed.identity);
    const backend = await openStorageInstance(
      this.registry,
      instance,
      { ...this.factoryContext, mode: managed.ready ? 'reopen' : 'create-or-adopt' },
      identities,
      managed.ready ? undefined : managed.operationId,
    );
    try {
      const identity = await backend.migration?.identify();
      if (
        identity &&
        [...identities].some(
          ([id, other]) => id !== instance.id && storageMigrationAliases(identity, other),
        )
      )
        throw new Error('storage_migration_alias');
      if (!managed.ready)
        await this.layout.compareAndSwap(layout.configRevision, async (current) => ({
          ...current,
          managedInstances: {
            ...current.managedInstances,
            [instance.id]: {
              operationId: managed.operationId,
              ready: true,
              ...(identity ? { identity } : {}),
            },
          },
        }));
      this.#backends.set(instance.id, backend);
    } catch (error) {
      await backend.close();
      throw error;
    }
  }

  async #startReplication(command: StorageTargetCommand): Promise<void> {
    const layout = await this.layout.transact(async (current) => {
      if (!current) throw new Error('storage_layout_missing');
      if (this.#commandRecord(current, command)) return { value: current };
      this.#assertControlRevision(current, command.expectedRevision);
      const destination = current.activeStorages.find(({ id }) => id === command.targetId);
      const target = this.#backends.get(command.targetId);
      const source = this.#backends.get(current.primaryStorageId);
      if (
        !destination ||
        current.synchronousStorageIds?.includes(destination.id) ||
        (this.supportsStorageStartup && destination.type === 'standard') ||
        !source?.migration ||
        !source.replication ||
        destination.id === current.primaryStorageId ||
        !target
      )
        throw new Error('storage_replication_target_unavailable');
      if (
        destination.type === 'standard'
          ? !target.migration || !target.replication
          : !target.auxiliary
      )
        throw new Error('storage_replication_target_unavailable');
      const replication = current.replication ?? { epoch: randomUUID(), targets: [] };
      const next: StorageLayout = {
        ...current,
        configRevision: current.configRevision + 1,
        replication: {
          ...replication,
          targets: [...new Set([...replication.targets, destination.id])],
        },
        storageCommands: [
          ...(current.storageCommands ?? []),
          {
            operationId: command.operationId,
            action: 'migrate',
            targetId: destination.id,
            expectedRevision: command.expectedRevision,
          },
        ],
      };
      return { value: next, next };
    });
    await this.#resumeReplication(layout);
  }

  async #resumeReplication(layout: StorageLayout): Promise<void> {
    if (!layout.replication) return;
    if (!this.#replication) {
      await activatePublishedStorageEpoch(layout, this.#backends);
      const epoch = layout.replication.epoch;
      this.#replication = new StorageReplicationCoordinator({
        source: this.#backends.get(layout.primaryStorageId)!,
        epoch,
        target: (id) => this.#backends.get(id),
        seed: async (id) => (await this.layout.read())?.replication?.seeds?.[id],
        recordSeed: (id, seed) => this.#recordSeed(epoch, id, seed),
        mayRebaseline: async (id, identity, previous) => {
          const current = await this.layout.read();
          return !!current && this.#mayRebaseline(current, epoch, id, identity, previous);
        },
        whileIdle: (prune) =>
          this.layout.transact(async (current) => {
            if (
              !current?.pendingPublication &&
              current?.replication?.epoch === epoch &&
              current.replication.targets.length === 0 &&
              Object.keys(current.replication.seeds ?? {}).length === 0
            )
              await prune();
            return { value: undefined };
          }),
      });
    }
    for (const id of layout.replication.targets) {
      const instance = layout.activeStorages.find((item) => item.id === id);
      if (instance) this.#replication.enroll(id, instance.type);
    }
    this.#replication.maintainIdle();
  }

  #mayRebaseline(
    layout: StorageLayout,
    epoch: string,
    id: string,
    identity: StorageMigrationIdentity,
    previous: StorageReplicationPoint,
  ): boolean {
    const managed = layout.managedInstances?.[id];
    const expected = managed?.ready ? managed.identity : expectedStorageIdentity(layout, id);
    return (
      this.#exclusive &&
      !layout.pendingPublication &&
      layout.primaryStorageId !== id &&
      layout.replication?.epoch === epoch &&
      layout.replication.targets.includes(id) &&
      storageRebaselineWithinBoundary(layout, id, previous) &&
      layout.activeStorages.some(
        (instance) => instance.id === id && instance.type === 'standard',
      ) &&
      !!expected?.fileKey &&
      storageMigrationIdentityMatches(expected, identity)
    );
  }

  #recordSeed(epoch: string, id: string, seed: StorageSeed): Promise<void> {
    return this.layout.transact(async (layout) => {
      const replication = layout?.replication;
      if (
        !layout ||
        !replication ||
        replication.epoch !== epoch ||
        !replication.targets.includes(id) ||
        layout.pendingPublication ||
        (seed.previousPoint &&
          !this.#mayRebaseline(layout, epoch, id, seed.targetIdentity, seed.previousPoint))
      )
        throw new Error('storage_replication_configuration_changed');
      return {
        value: undefined,
        next: {
          ...layout,
          configRevision: layout.configRevision + 1,
          replication: { ...replication, seeds: { ...replication.seeds, [id]: seed } },
        },
      };
    });
  }

  async #requestPrimary(command: StoragePrimaryCommand): Promise<StoragePublicationStatus> {
    const layout = await this.layout.read();
    if (!layout) throw new Error('storage_layout_missing');
    if (layout.synchronousStorageIds) return this.#requestSynchronousPrimary(layout, command);
    if (command.online) throw new Error('storage_publication_invalid_target');
    return this.#requestOnlinePrimary(command);
  }

  async #requestSynchronousPrimary(
    layout: StorageLayout,
    command: StoragePrimaryCommand,
  ): Promise<StoragePublicationStatus> {
    const synchronous = command.online ? 'online' : 'restart';
    const previous = layout.publications?.find(
      ({ request }) => request.operationId === command.operationId,
    );
    const pending =
      layout.pendingPublication?.operationId === command.operationId
        ? layout.pendingPublication
        : undefined;
    const replay = previous?.request ?? pending;
    if (replay) {
      if (
        replay.synchronous !== synchronous ||
        replay.targetId !== command.targetId ||
        replay.expectedRevision !== command.expectedRevision
      )
        throw new Error('storage_publication_operation_conflict');
      return {
        operationId: replay.operationId,
        sourceId: replay.sourceId,
        targetId: replay.targetId,
        expectedRevision: replay.expectedRevision,
        ...(previous?.result ?? { state: 'pending' }),
      };
    }
    this.#assertControlRevision(layout, command.expectedRevision);
    const router = this.#router;
    const source = this.#backends.get(layout.primaryStorageId);
    const target = this.#backends.get(command.targetId);
    if (
      !router ||
      layout.replication ||
      layout.scheduledRetirements?.some(
        (entry) =>
          entry.targetId === command.targetId &&
          !isMigrationRetirement(layout.storageCreations, entry),
      ) ||
      command.targetId === layout.primaryStorageId ||
      !layout.synchronousStorageIds?.includes(command.targetId) ||
      !source?.migration ||
      !target?.migration ||
      !target.synchronousWrites
    )
      throw new Error('storage_publication_invalid_target');
    const [sourceIdentity, targetIdentity] = await Promise.all([
      source.migration.identify(),
      target.migration.identify(),
    ]);
    const publish = () =>
      queueStoragePublication(
        synchronous === 'online' ? this.publishStorage : this.#queuePublication,
        layout.primaryStorageId,
        this.#backends,
        this.#identifyForReopen,
        {
          synchronous,
          operationId: command.operationId,
          expectedRevision: command.expectedRevision,
          sourceId: layout.primaryStorageId,
          targetId: command.targetId,
          sourceIdentity,
          targetIdentity,
        },
      );
    if (synchronous === 'restart') return publish();
    return router.pause(async () => {
      let failure: unknown;
      try {
        await configureSynchronousStorage(layout, this.#backends, command.targetId);
        await publish();
      } catch (error) {
        failure = error;
      }

      // Publication may throw while sealing the recovery receipt, after db.json was replaced.
      // Reconcile against the durable route before allowing another operation to begin.
      try {
        const current = await this.layout.read();
        const publication = current && lastStoragePublication(current);
        if (
          current?.primaryStorageId === command.targetId &&
          publication?.operationId === command.operationId &&
          publication.state === 'committed'
        ) {
          router.select(target.storage);
          this.#snapshot = {
            ...this.#snapshot,
            primaryStorageId: current.primaryStorageId,
            configRevision: current.configRevision,
            publication,
          };
          return publication;
        }
        if (current?.primaryStorageId !== layout.primaryStorageId)
          throw new Error('storage_primary_route_changed');
        await configureSynchronousStorage(current, this.#backends);
      } catch (error) {
        router.stop();
        throw error;
      }
      throw failure ?? new Error('storage_publication_not_committed');
    });
  }

  async #requestOnlinePrimary(command: StorageTargetCommand): Promise<StoragePublicationStatus> {
    const layout = await this.layout.read();
    if (!layout) throw new Error('storage_layout_missing');
    const previous = layout.publications?.find(
      ({ request }) => request.operationId === command.operationId,
    );
    const pending =
      layout.pendingPublication?.operationId === command.operationId
        ? layout.pendingPublication
        : undefined;
    const request = previous?.request ?? pending;
    if (request) {
      if (
        !request.online ||
        request.targetId !== command.targetId ||
        request.expectedRevision !== command.expectedRevision
      )
        throw new Error('storage_control_operation_conflict');
      return {
        operationId: request.operationId,
        sourceId: request.sourceId,
        targetId: request.targetId,
        expectedRevision: request.expectedRevision,
        ...(previous?.result ?? { state: 'pending' }),
      };
    }
    this.#assertControlRevision(layout, command.expectedRevision);
    const target = this.#backends.get(command.targetId);
    const source = this.#backends.get(layout.primaryStorageId);
    if (
      !layout.replication?.targets.includes(command.targetId) ||
      layout.scheduledRetirements?.some(({ targetId }) => targetId === command.targetId) ||
      !layout.activeStorages.some(
        ({ id, type }) => id === command.targetId && type === 'standard',
      ) ||
      !source?.migration ||
      !source.replication ||
      !target?.migration ||
      !target.replication
    )
      throw new Error('storage_publication_invalid_target');
    const [leader, follower, sourceIdentity, targetIdentity] = await Promise.all([
      source.replication.state(),
      target.replication.state(),
      source.migration.identify(),
      target.migration.identify(),
    ]);
    if (
      leader?.role !== 'primary' ||
      follower?.role !== 'follower' ||
      leader.point.epoch !== layout.replication.epoch ||
      !pointsEqual(leader.point, follower.point)
    )
      throw new Error('storage_replication_target_not_caught_up');
    return queueStoragePublication(
      this.#queuePublication,
      layout.primaryStorageId,
      this.#backends,
      this.#identifyForReopen,
      {
        operationId: command.operationId,
        sourceId: layout.primaryStorageId,
        targetId: command.targetId,
        expectedRevision: command.expectedRevision,
        sourceIdentity,
        targetIdentity,
        online: leader.point,
      },
    );
  }

  close(): Promise<void> {
    this.#stopping = true;
    clearTimeout(this.#lifecycleTimer);
    const routed = this.#router?.stop();
    return (this.#closing ??= this.#commandTail
      .then(async () => {
        await routed;
        await this.#replication?.close();
        await this.#shutdown();
      })
      .catch((error: unknown) => {
        this.#closing = undefined;
        throw error;
      }));
  }
}
