import type { CustomModel, ShellEnvironment } from '@hh/harness-adapter/driver';

export interface PiOptions {
  cwd: string;
  command?: string;
  commandArgs?: string[];
  customModels?: readonly CustomModel[];
  /** Explicit native history directory. Omission keeps sessions in memory. */
  sessionDir?: string;
  /** Host-owned environment, prepared after command approval and released with this driver. */
  shellEnvironment?: ShellEnvironment;
}

export type HarnessConfiguration = PiOptions;
export interface PluginOptions {}
export interface PluginResults {}
