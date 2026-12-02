import { createRequire } from 'node:module';
import type { NativePluginOptions, NativePluginResults } from './native-plugin-configuration.js';

export type { NativePluginOptions, NativePluginResults } from './native-plugin-configuration.js';

const require = createRequire(import.meta.url);
export function createNativePlugin<K extends keyof NativePluginOptions>(
  kind: K,
  options: NativePluginOptions[K],
): NativePluginResults[K] {
  const built = require('./selected-plugins.cjs') as {
    createNativePlugin(kind: K, options: NativePluginOptions[K]): NativePluginResults[K];
  };
  return built.createNativePlugin(kind, options);
}
