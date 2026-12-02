import { desktopBridge } from './desktop-bridge.js';
import { desktopIdentity } from './account-client.js';

// Called only for an uncaught React root error; recoverable errors stay local.
const reported = new Map<string, number>();
let previousView = '';
export function recordMonitoringView(page: string, targetId?: string): void {
  const bridge = desktopBridge();
  const identity = desktopIdentity();
  if (!bridge || !identity) return;
  const next = JSON.stringify([identity, page, targetId]);
  if (next === previousView) return;
  previousView = next;
  void bridge
    .postMessage({ method: 'recordBreadcrumb', identity, page, ...(targetId ? { targetId } : {}) })
    .catch(() => {});
}
export function reportRendererError(error: unknown): void {
  const bridge = desktopBridge();
  if (!bridge) return;
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
  const stack = (error instanceof Error ? (error.stack ?? '') : '').slice(0, 4000);
  const key = message + stack;
  if (Date.now() - (reported.get(key) ?? 0) < 300_000) return;
  if (reported.size >= 32) reported.delete(reported.keys().next().value!);
  reported.set(key, Date.now());
  void bridge
    .postMessage({ method: 'reportMonitoring', code: 'renderer_crash', message, stack })
    .catch(() => {});
}
