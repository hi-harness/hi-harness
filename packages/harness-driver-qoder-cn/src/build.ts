import type { DriverPort } from '@hi-harness/harness-adapter/driver';
import type { HarnessConfiguration } from '@hi-harness/harness-driver-qoder-cn/contract';
import { QoderCnDriver } from './adapters/qoder-cn.js';

export function createDriver(options: HarnessConfiguration): DriverPort {
  return new QoderCnDriver(options);
}
export const modelProtocols = QoderCnDriver.customModelProtocols;
