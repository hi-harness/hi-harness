// @ts-check
// Pure startup path rules, also used by dev launchers before the first TS build.
import path from 'node:path';

/** @param {string} value @param {string} baseDirectory @param {string} [field] */
export function resolveConfigPath(value, baseDirectory, field = 'path') {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value))
    throw new Error(`Invalid configuration at ${field}: expected a nonempty path`);
  return path.resolve(baseDirectory, value);
}

/** A bare executable is looked up on PATH; a path belongs to its config file.
 * @param {string} value @param {string} baseDirectory
 */
export function resolveCommand(value, baseDirectory) {
  const resolved = resolveConfigPath(value, baseDirectory, 'command');
  return value.includes('/') || value.includes('\\') ? resolved : value;
}

/** @param {Pick<import('./api.js').HhConfigFile, 'storage' | 'databasePath' | 'runtimeConfigPath' | 'ingestionConfigPath'>} file
 * @param {Readonly<Record<string, string | undefined>>} env
 * @param {string} baseDirectory
 * @param {string} [launchDirectory] Legacy HH_DATABASE_PATH is launch-directory-relative.
 */
export function resolveServicePaths(file, env, baseDirectory, launchDirectory = baseDirectory) {
  const dataRootExplicit = env.HH_DATA_DIR !== undefined || file.storage?.dataRoot !== undefined;
  if (env.HH_DATA_DIR !== undefined && !path.isAbsolute(env.HH_DATA_DIR))
    throw new Error('HH_DATA_DIR must be an absolute directory path');
  const dataRoot = resolveConfigPath(
    env.HH_DATA_DIR ?? file.storage?.dataRoot ?? '.data',
    baseDirectory,
    'storage.dataRoot',
  );
  const runtime = env.HH_RUNTIME_CONFIG ?? file.runtimeConfigPath;
  const ingestion = env.HH_INGESTION_CONFIG ?? file.ingestionConfigPath;
  const databasePathExplicit =
    env.HH_DATABASE_PATH !== undefined || file.databasePath !== undefined;
  const database = env.HH_DATABASE_PATH ?? file.databasePath;
  return {
    dataRoot,
    dataRootExplicit,
    databasePathExplicit,
    databasePath:
      database === undefined
        ? dataRootExplicit || runtime !== undefined || ingestion !== undefined
          ? path.join(dataRoot, 'db', 'pa.sqlite')
          : path.resolve(launchDirectory, '.runtime/conversations.sqlite')
        : resolveConfigPath(
            database,
            env.HH_DATABASE_PATH === undefined ? baseDirectory : launchDirectory,
            'databasePath',
          ),
    ...(runtime === undefined
      ? {}
      : { runtimeConfigPath: resolveConfigPath(runtime, baseDirectory, 'runtimeConfigPath') }),
    ...(ingestion === undefined
      ? {}
      : {
          ingestionConfigPath: resolveConfigPath(ingestion, baseDirectory, 'ingestionConfigPath'),
        }),
  };
}

/** Reconcile the legacy ingestion root before writing tokens or opening storage.
 * @param {string | undefined} legacy
 * @param {string} baseDirectory
 * @param {string | undefined} [inherited]
 * @param {string | undefined} [fallback]
 */
export function resolveIngestionDataRoot(legacy, baseDirectory, inherited, fallback) {
  const previous =
    legacy === undefined ? undefined : resolveConfigPath(legacy, baseDirectory, 'dataDirectory');
  if (inherited !== undefined && previous !== undefined && path.resolve(inherited) !== previous)
    throw new Error('ingestion_data_directory_conflicts_with_storage_data_root');
  const selected = inherited ?? previous ?? fallback;
  if (selected === undefined) throw new Error('ingestion_data_directory_required');
  return resolveConfigPath(selected, baseDirectory, 'dataDirectory');
}
