import { join } from 'node:path';
import type { MemoryStore, RecentJsonlStore, RecentMemoryStore } from '@hh/memory/storage-ports';
import type { ModelUsageStore, PromptCaptureStore } from '@hh/model-usage';
import type { InstalledPlugins } from '@hh/plugin-sdk';
import type { SqliteStorageHandle, SqliteStorageOptions, StorageService } from '@hh/storage';
import type { StorageBackend, StorageFormatRegistration } from '@hh/storage/backend';
import { installedPlugins } from '../installed-plugins.js';

interface RuntimeStorage extends SqliteStorageHandle {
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
  format.type === 'standard' && format.format === 'sqlite' && format.formatVersion === 1;

export async function loadRuntimeStorageFormats(plugins: InstalledPlugins) {
  const formats = await plugins.storages();
  if (formats.some(isInitialFormat) || !process.env['HH_PLUGIN_CATALOG']) return formats;
  const bundled = await (await installedPlugins()).storages();
  return [...formats, ...bundled.filter(isInitialFormat)];
}

export async function runtimeStorage(backend: StorageBackend) {
  if (isRuntimeStorage(backend.storage)) return backend.storage;
  await backend.close();
  throw new Error('Storage plugin does not expose the Runtime stores');
}

/** Existing data roots start with the bundled SQLite format until a route is configured. */
export async function openRuntimeStorage(plugins: InstalledPlugins, options: SqliteStorageOptions) {
  const formats = await loadRuntimeStorageFormats(plugins);
  const initialFormats = formats.filter(isInitialFormat);
  const factory = initialFormats[0];
  if (!factory || initialFormats.length !== 1)
    throw new Error('Expected exactly one SQLite v1 storage plugin');

  const { databasePath, ...context } = options;
  const config = factory.configSchema.parse({
    databasePath: databasePath ?? join(context.dataRoot, 'db', 'pa.sqlite'),
  });
  return runtimeStorage(
    await factory.create(config, { ...context, instanceId: 'standard-sqlite-1-001' }),
  );
}
