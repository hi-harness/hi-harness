import { createOpenClawPlugin } from './plugins/openclaw.js';
import { createOpenClawBridgePlugin } from './plugins/bridge.js';

export const nativePlugins = {
  openclaw: createOpenClawPlugin,
  'openclaw-bridge': createOpenClawBridgePlugin,
};
