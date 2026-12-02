import type { DriverPort } from '@hh/harness-adapter/driver';
import type { HarnessConfiguration } from '@hh/harness-driver-openclaw/contract';
import { OpenClawDriver } from './adapters/openclaw.js';

export function createDriver(options: HarnessConfiguration): DriverPort {
  return new OpenClawDriver(options);
}
export const modelProtocols = OpenClawDriver.customModelProtocols;
