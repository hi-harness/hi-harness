import type { DriverPort } from '@hi-harness/harness-adapter/driver';
import type { HarnessConfiguration } from '@hi-harness/harness-driver-gemini/contract';
import { GeminiDriver } from './adapters/gemini.js';

export function createDriver(options: HarnessConfiguration): DriverPort {
  return new GeminiDriver(options);
}
export const modelProtocols = GeminiDriver.customModelProtocols;
