import { dirname, join, resolve } from 'node:path';
import { canonicalWorkspaceRoot, WorkspaceReadError } from '@hh/fs';
import type { MemoryStore, RecentJsonlStore, RecentMemoryStore } from '@hh/memory/storage-ports';
import type { ModelUsageStore, PromptCaptureStore } from '@hh/model-usage';
import { createPluginRegistry, type InstalledPlugins, type PluginRegistry } from '@hh/plugin-sdk';
import type { SqliteStorageHandle, SqliteStorageOptions, StorageService } from '@hh/storage';
import { storageFormatKey, type StorageFormatRegistration } from '@hh/storage/backend';
import { StorageManager, StorageRegistry } from '@hh/storage/manager';
import { bundledInstalledPlugins } from '../installed-plugins.js';

export interface RuntimeStorage extends SqliteStorageHandle {
  readonly intelligence: {
    readonly usage: ModelUsageStore;
    readonly prompts: PromptCaptureStore;
    readonly memory: {
      readonly memory: MemoryStore;
      readonly recentMemory: RecentMemoryStore;
      readonly recentJsonl: RecentJsonlStore;
    };
  };
}

export async function closeRuntimeStorage(manager: StorageManager): Promise<void> {
  try {
    await manager.close();
  } catch (error) {
    // The manager keeps track of which handles still need to close.
    try {
      await manager.close();
    } catch (retryError) {
      throw new AggregateError([error, retryError], 'Runtime storage shutdown failed');
    }
  }
}

function isRuntimeStorage(value: StorageService): value is RuntimeStorage {
  const storage = value as Partial<RuntimeStorage>;
  return Boolean(
    storage.accounts &&
      storage.goals &&
      storage.tasks &&
      storage.goalProgress &&
      storage.intelligence?.usage &&
      storage.intelligence.prompts &&
      storage.intelligence.memory &&
      typeof storage.databasePath === 'string' &&
      typeof storage.schemaVersion === 'number' &&
      typeof storage.readHistory === 'function' &&
      typeof storage.close === 'function',
  );
}

const isInitialFormat = (format: StorageFormatRegistration) =>
  format.type === 'standard' && format.format === 'sqlite' && format.formatVersion === 2;

const bundledSQLiteId = 'sqlite-storage';

export async function loadRuntimeStorageFormats(
  plugins: InstalledPlugins,
  pluginRegistry: PluginRegistry,
) {
  const isEnabled = (id: string) => pluginRegistry.policy(id)?.enabled !== false;
  const formats = await plugins.storages(isEnabled);
  if (
    formats.some(isInitialFormat) ||
    pluginRegistry.list().some(({ manifest }) => manifest.id === bundledSQLiteId)
  )
    return formats;
  const bundled = await bundledInstalledPlugins();
  if (!bundled) return formats;

  bundled.register(pluginRegistry, ({ kind, id }) => kind === 'storage' && id === bundledSQLiteId);
  const fallback = await bundled.storages((id) => id === bundledSQLiteId && isEnabled(id));
  const existing = new Set(formats.map(storageFormatKey));
  return [...formats, ...fallback.filter((format) => !existing.has(storageFormatKey(format)))];
}

/** Bootstrap the installed v2 format, retaining the legacy path for startup upgrades. */
export async function openRuntimeStorage(
  plugins: InstalledPlugins,
  options: SqliteStorageOptions & {
    readonly databasePathExplicit?: boolean;
    readonly supportsStorageStartup?: boolean;
    readonly storageStartupOperationId?: string;
    readonly assertStartupMigrationCurrent?: () => void;
  },
  pluginRegistry = createPluginRegistry(),
) {
  plugins.register(pluginRegistry);
  const registry = new StorageRegistry();
  for (const registration of await loadRuntimeStorageFormats(plugins, pluginRegistry)) {
    registry.registerFormat({
      ...registration,
      async create(config, context) {
        const backend = await registration.create(config, context);
        if (registration.type === 'standard' && !isRuntimeStorage(backend.storage)) {
          await backend.close();
          throw new Error('Storage plugin does not expose the Runtime stores');
        }
        return backend;
      },
      ...(registration.provisionManagedCopy && {
        async provisionManagedCopy(config, context, source, copyOptions) {
          const backend = await registration.provisionManagedCopy!(
            config,
            context,
            source,
            copyOptions,
          );
          if (!isRuntimeStorage(backend.storage)) {
            await backend.close();
            throw new Error('Storage plugin does not expose the Runtime stores');
          }
          return backend;
        },
      }),
    });
  }

  const { databasePath, databasePathExplicit, ...context } = options;
  const fallback = join(context.dataRoot, 'db', 'pa.sqlite');
  const configuredPath = resolve(databasePath ?? fallback);
  const config =
    !databasePathExplicit && configuredPath === fallback ? {} : { databasePath: configuredPath };
  const manager = await StorageManager.open({
    ...context,
    registry,
    initial: { type: 'standard', format: 'sqlite', formatVersion: 2, config: {} },
    legacyInitial: { type: 'standard', format: 'sqlite', formatVersion: 1, config },
  });
  if (!isRuntimeStorage(manager.storage)) {
    await manager.close();
    throw new Error('Storage plugin does not expose the Runtime stores');
  }
  try {
    return { storage: manager.storage, manager, artifactRoot: await artifactRoot(configuredPath) };
  } catch (error) {
    await manager.close();
    throw error;
  }
}

async function artifactRoot(databasePath: string) {
  // Runtime artifacts predate routing. They follow the configured database, not the current primary.
  const directory = dirname(databasePath);
  try {
    return dirname(await canonicalWorkspaceRoot(directory));
  } catch (error) {
    if (!(error instanceof WorkspaceReadError) || error.code !== 'not_found') throw error;
    return dirname(directory);
  }
}
