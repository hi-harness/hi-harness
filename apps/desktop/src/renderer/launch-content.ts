import { desktopBridge, windowsHost, windowsRequest } from './desktop-bridge.js';
import { useEffect } from 'react';

export function useLaunchContent(ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    const bridge = desktopBridge();
    if (bridge) {
      // A transparent WebKit window can throttle frame callbacks.
      void bridge.postMessage({ method: 'launchContentReady' }).catch(() => {});
      return;
    }
    if (!windowsHost()) return;
    // WebView2 can paint behind the cloaked window. Allow a paint between frames,
    // with a bounded fallback in case Windows throttles the background surface.
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(show);
    });
    const fallback = window.setTimeout(show, 750);
    function cancel() {
      cancelAnimationFrame(firstFrame);
      cancelAnimationFrame(secondFrame);
      window.clearTimeout(fallback);
    }
    function show() {
      cancel();
      void windowsRequest('launchContentReady').catch(() => {});
    }
    return cancel;
  }, [ready]);
}
