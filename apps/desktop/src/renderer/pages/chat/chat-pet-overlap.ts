import { useLayoutEffect, type RefObject } from 'react';
import { desktopBridge } from '../../host/desktop-bridge.js';
import { desktopIdentity } from '../../host/account-client.js';

type Bounds = Pick<DOMRectReadOnly, 'left' | 'top' | 'right' | 'bottom'>;
const maxVisibleMessages = 128;

export function visibleMessageBounds(viewport: Bounds, bubbles: Iterable<Bounds>) {
  const frames: Bounds[] = [];
  for (const bubble of bubbles) {
    const left = Math.max(viewport.left, bubble.left);
    const top = Math.max(viewport.top, bubble.top);
    const right = Math.min(viewport.right, bubble.right);
    const bottom = Math.min(viewport.bottom, bubble.bottom);
    if (left < right && top < bottom) frames.push({ left, top, right, bottom });
    if (frames.length === maxVisibleMessages) break;
  }
  return frames;
}

export function useChatPetOverlap(
  enabled: boolean,
  scroller: RefObject<HTMLDivElement | null>,
  track: RefObject<HTMLDivElement | null>,
) {
  useLayoutEffect(() => {
    const native = desktopBridge();
    const viewport = scroller.current;
    const messages = track.current;
    if (!enabled || !native || !viewport || !messages) return;
    let scheduled = 0;
    let previous = '';
    const publish = (frames: Bounds[]) => {
      const key = JSON.stringify(frames);
      if (key === previous) return;
      previous = key;
      void native
        .postMessage({ method: 'chatPetOverlap', identity: desktopIdentity(), frames })
        .catch(() => {});
    };
    function* bubbleBounds(container: HTMLElement) {
      for (const bubble of container.querySelectorAll('[data-chat-message] .bubble')) {
        yield bubble.getBoundingClientRect();
      }
    }
    const measure = () => {
      scheduled = 0;
      publish(
        document.visibilityState === 'visible'
          ? visibleMessageBounds(viewport.getBoundingClientRect(), bubbleBounds(messages))
          : [],
      );
    };
    const schedule = () => {
      if (!scheduled) scheduled = requestAnimationFrame(measure);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(viewport);
    resize.observe(messages);
    const changes = new MutationObserver(schedule);
    changes.observe(messages, { childList: true, subtree: true });
    viewport.addEventListener('scroll', schedule, { passive: true });
    document.addEventListener('visibilitychange', schedule);
    schedule();
    return () => {
      resize.disconnect();
      changes.disconnect();
      viewport.removeEventListener('scroll', schedule);
      document.removeEventListener('visibilitychange', schedule);
      cancelAnimationFrame(scheduled);
      publish([]);
    };
  }, [enabled, scroller, track]);
}
