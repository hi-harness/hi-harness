import type { AcpSessionDriverOptions } from '@hi-harness/harness-adapter/driver-acp';

/** The host authorizes cwd. A conversation cannot redirect the CLI to another workspace. */
export interface HarnessConfiguration extends AcpSessionDriverOptions {
  /** Only the executing host may authorize additional managed Main and Goal directories. */
  isManagedWorkspace?: (cwd: string) => Promise<boolean>;
}
export interface PluginOptions {}
export interface PluginResults {}
