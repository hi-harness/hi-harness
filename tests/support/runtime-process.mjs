export const runtimeStdio =
  process.platform === 'win32' ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'];

export function requestRuntimeStop(child) {
  if (process.platform === 'win32') {
    if (child.connected) child.disconnect();
  } else child.kill('SIGTERM');
}
