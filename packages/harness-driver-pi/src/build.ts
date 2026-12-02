import type { DriverPort } from '@hh/harness-adapter/driver';
import type { HarnessConfiguration } from '@hh/harness-driver-pi/contract';
import { PiDriver } from './adapters/pi.js';

export function createDriver(options: HarnessConfiguration): DriverPort {
  return new PiDriver(options);
}
export const modelProtocols = PiDriver.customModelProtocols;
