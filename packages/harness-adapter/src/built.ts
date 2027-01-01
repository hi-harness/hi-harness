import { createRequire } from 'node:module';
import { Harness } from './harness.js';
import type { CustomModelProtocol, DriverPort, SidechatForkCapabilities } from './api.js';
import type { HarnessOptions } from './build-configuration.js';
export type { HarnessOptions } from './build-configuration.js';

const require = createRequire(import.meta.url);
interface BuiltHarnesses {
  createDriver<K extends keyof HarnessOptions>(kind: K, options: HarnessOptions[K]): DriverPort;
  modelProtocols(
    kind: keyof HarnessOptions,
    transport?: 'acp' | 'http',
  ): readonly CustomModelProtocol[];
  sidechatForks(kind: keyof HarnessOptions): SidechatForkCapabilities | undefined;
}
function built(): BuiltHarnesses {
  return require('./selected-harnesses.cjs') as BuiltHarnesses;
}
/** Native implementations are fixed by the installed build, never registered at runtime. */
export function createHarness<K extends keyof HarnessOptions>(
  kind: K,
  options: HarnessOptions[K],
): Harness {
  return new Harness(built().createDriver(kind, options));
}
export function harnessModelProtocols(kind: keyof HarnessOptions, transport?: 'acp' | 'http') {
  return built().modelProtocols(kind, transport);
}
export function harnessSidechatForks(kind: keyof HarnessOptions) {
  return built().sidechatForks(kind);
}
export function selectedHarnesses(): readonly string[] {
  const selection = require('./harness-selection.json') as { drivers: string[] };
  return Object.freeze(selection.drivers);
}
