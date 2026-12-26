import type { HarnessConfiguration } from '@hi-harness/harness-driver-mimo/contract';
import { MiMoDriver } from './index.js';

export function createDriver(options: HarnessConfiguration) {
  return new MiMoDriver(options);
}

export const modelProtocols = [] as const;
