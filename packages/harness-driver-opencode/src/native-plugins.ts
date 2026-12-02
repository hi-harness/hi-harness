import { createOpenCodePlugin } from './plugins/opencode.js';
import { createOpenCodeBridgePlugin } from './plugins/bridge.js';

export const nativePlugins = {
  opencode: createOpenCodePlugin,
  'opencode-bridge': createOpenCodeBridgePlugin,
};
