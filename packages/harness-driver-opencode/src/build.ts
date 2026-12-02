import type { DriverPort } from '@hh/harness-adapter/driver';
import type { HarnessConfiguration } from '@hh/harness-driver-opencode/contract';
import { OpenCodeDriver } from './adapters/opencode.js';

export function createDriver(options: HarnessConfiguration): DriverPort {
  return new OpenCodeDriver(options);
}
export const modelProtocols = OpenCodeDriver.customModelProtocols;
