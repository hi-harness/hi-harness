/** Desktop renderer and native collector host. */
export const application = {
  name: 'hi harness',
  fullName: 'hi harness',
  status: 'frontend-preview',
} as const;
export { startNativeCollector } from './collector.js';
export type * from './api.js';
export type { DesktopPresentation, DesktopSetupHost, CliState } from './setup-api.js';
