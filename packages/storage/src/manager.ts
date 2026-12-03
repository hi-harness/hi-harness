import { join } from 'node:path';
import type { JsonValue } from '@hh/contracts';
import { acquirePrivateProcessOwner, preparePrivateDirectory } from '@hh/fs';
import type { StorageService } from './api.js';
import {
  MissingStorageDataError,
  storageFormatKey,
  validateStorageFormatRegistration,
  type StorageBackend,
  type StorageConnectionConfig,
  type StorageFormatKey,
  type StorageFormatRegistration,
  type StorageOpenContext,
} from './backend.js';
import {
  createManagedStorageLayout,
  nextStorageInstanceId,
  type StorageInstanceConfiguration,
  type StorageLayout,
  type StorageLayoutStore,
  type StoragePublicationQueue,
} from './layout.js';
import {
  storageMigrationAliases,
  storageMigrationIdentityMatches,
  type StorageMigrationIdentity,
} from './migration.js';
import {
  expectedStorageIdentity,
  lastStoragePublication,
  publishPendingStorage,
  queueStoragePublication,
  type StoragePublicationRequest,
  type StoragePublicationStatus,
} from './publication.js';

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
): StorageLayout {
  const id = nextStorageInstanceId(initial, []);
  const registration = registry.getFormat(initial);
  if (!registration) throw new StorageOpenError(id, 'format_unavailable');
  const { type, format, formatVersion, formatComment } = registration;
  return {
    configRevision: 1,
    primaryStorageId: id,
    activeStorages: [{ id, type, format, formatVersion, formatComment, config: initial.config }],
  };
}

async function openStorageInstance<Service extends StorageService>(
  registry: StorageRegistry<Service>,
  instance: StorageInstanceConfiguration,
  context: Omit<StorageOpenContext, 'instanceId'>,
  identities: Map<string, StorageMigrationIdentity>,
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

export class StorageManager<Service extends StorageService = StorageService> {
  readonly storage: Service;
  readonly layout: StorageLayoutStore;
  readonly #snapshot: StorageManagerSnapshot;
  readonly #backends: ReadonlyMap<string, StorageBackend<Service>>;
  readonly #shutdown: () => Promise<void>;
  readonly #exclusive: boolean;
  readonly #queuePublication: StoragePublicationQueue;
  readonly #identifyForReopen: (
    instance: StorageInstanceConfiguration,
  ) => Promise<StorageMigrationIdentity | undefined>;
  #stopping = false;

  private constructor(
    snapshot: StorageManagerSnapshot,
    layout: StorageLayoutStore,
    backends: ReadonlyMap<string, StorageBackend<Service>>,
    primary: StorageBackend<Service>,
    shutdown: () => Promise<void>,
    exclusive: boolean,
    queuePublication: StoragePublicationQueue,
    identifyForReopen: (
      instance: StorageInstanceConfiguration,
    ) => Promise<StorageMigrationIdentity | undefined>,
  ) {
    this.#snapshot = snapshot;
    this.layout = layout;
    this.#backends = backends;
    this.storage = primary.storage;
    this.#shutdown = shutdown;
    this.#exclusive = exclusive;
    this.#queuePublication = queuePublication;
    this.#identifyForReopen = identifyForReopen;
  }

  static async open<Service extends StorageService>({
    registry,
    initial,
    ...context
  }: StorageManagerOptions<Service>): Promise<StorageManager<Service>> {
    const dataRoot = await preparePrivateDirectory(context.dataRoot);
    const { layout, initialize, queue, complete } = createManagedStorageLayout(dataRoot);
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
      const current = (await layout.read()) ?? (await layout.recoverMissingLayout());
      if (!current && (await layout.hasPublishedLayout()))
        throw new Error('storage_layout_missing');
      const selected = current ?? initialLayout(registry, initial);
      const { primaryStorageId, activeStorages } = selected;
      const identities = new Map<string, StorageMigrationIdentity>();
      const identityFailures = new Set<string>();
      for (const { id } of activeStorages) {
        const identity = expectedStorageIdentity(selected, id);
        if (identity) identities.set(id, identity);
      }
      const factoryContext: Omit<StorageOpenContext, 'instanceId'> = {
        ...context,
        dataRoot,
        mode: current ? 'reopen' : 'create-or-adopt',
      };
      const primary = await openStorageInstance(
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
      });
      backends.set(primaryStorageId, primary);
      const instances: StorageInstanceStatus[] = [];
      for (const { config, ...description } of activeStorages) {
        if (description.id === primaryStorageId) {
          instances.push({ ...description, state: 'ready' });
          continue;
        }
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
        published = await publishPendingStorage(complete, current, backends, identityFailures);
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
      await layout.markPublishedLayout();
      const publication = lastStoragePublication(published);
      const snapshot = {
        configRevision: published.configRevision,
        primaryStorageId: published.primaryStorageId,
        instances,
        ...(publication ? { publication } : {}),
      };
      return new StorageManager(
        snapshot,
        layout,
        backends,
        backends.get(published.primaryStorageId)!,
        shutdown,
        context.exclusive === true,
        queue,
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
      );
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
    return this.#stopping ? undefined : this.#backends.get(instanceId);
  }

  /** Persist an explicit request without changing the route of the running Runtime. */
  requestPrimaryPublication(request: StoragePublicationRequest): Promise<StoragePublicationStatus> {
    if (this.#stopping) return Promise.reject(new Error('storage_closed'));
    if (!this.#exclusive) return Promise.reject(new Error('storage_publication_requires_owner'));
    return queueStoragePublication(
      this.#queuePublication,
      this.#snapshot.primaryStorageId,
      this.#backends,
      this.#identifyForReopen,
      request,
    );
  }

  close(): Promise<void> {
    this.#stopping = true;
    return this.#shutdown();
  }
}
