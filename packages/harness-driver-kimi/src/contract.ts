import type { AcpDriverOptions } from '@hi-harness/harness-adapter/driver-acp';

/** Configuration for the local Kimi Code CLI (`kimi acp`) driver. */
export interface KimiOptions extends AcpDriverOptions {}

export type HarnessConfiguration = KimiOptions;
export interface PluginOptions {}
export interface PluginResults {}
