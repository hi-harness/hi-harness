import type { HhConfigFile } from '../api.js';

/** Private parent/child messages. Credentials never travel on argv or the public Gateway. */
export interface RuntimeLaunchInput {
  file: HhConfigFile;
  directory: string;
  resources: string;
  env: Record<string, string>;
  memoryEnvironment: Record<string, string>;
  storageControlToken?: string;
  codexLogin?: {
    isolatedCodexHome?: boolean | undefined;
    reuseLocalCodexLogin?: boolean | undefined;
    localCodexAccountKey?: string | undefined;
  };
  diagnostics?: { logPath: string; build: import('@hh/contracts').JsonValue };
}
export interface RuntimeReady {
  url: string;
  dataRoot: string;
  canRestart: boolean;
  storageControlAvailable?: true;
}

export const databaseBusyExitCode = 75;
export const configurationRestartExitCode = 76;
export const embeddingRestartExitCode = 77;
export const storageRestartExitCode = 78;

export { installedPlugins } from '../installed-plugins.js';
