import type { DriverPort } from '@hh/harness-adapter/driver';
import type { HarnessConfiguration } from '@hh/harness-driver-codex/contract';
import { CodexDriver } from './adapters/codex.js';

export function createDriver(options: HarnessConfiguration): DriverPort {
  return new CodexDriver(options);
}
export const modelProtocols = CodexDriver.customModelProtocols;
