import { useEffect, type RefObject } from 'react';
import { desktopBridge } from '../../host/desktop-bridge.js';
import { desktopIdentity } from '../../host/account-client.js';

type Bounds = Pick<DOMRectReadOnly, 'left' | 'top' | 'right' | 'bottom'>;
const maxVisibleMessages = 128;

export function visibleMessageBounds(
  viewport: Bounds,
  bubbles: Iterable<Bounds>,
  composerTop = viewport.bottom,
) {
  const frames: Bounds[] = [];
  for (const bubble of bubbles) {
    const left = Math.max(viewport.left, bubble.left);
    const top = Math.max(viewport.top, bubble.top);
    const right = Math.min(viewport.right, bubble.right);
    const bottom = Math.min(viewport.bottom, composerTop, bubble.bottom);
    if (left < right && top < bottom) frames.push({ left, top, right, bottom });
    if (frames.length === maxVisibleMessages) break;
  }
  return frames;
}

export function useChatPetOverlap(
  scroller: RefObject<HTMLDivElement | null>,
  track: RefObject<HTMLDivElement | null>,
  composerRef: RefObject<HTMLDivElement | null> | null,
) {
  // The composer is a later sibling, so its ref is ready after layout effects.
  useEffect(() => {
    const native = desktopBridge();
    const viewport = scroller.current;
    const messages = track.current;
    const composer = composerRef?.current;
    if (!composer || !native || !viewport || !messages) return;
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
      // Occlusion does not end an overlap. AppKit handles focus changes.
      if (document.visibilityState !== 'visible') return;
      publish(
        visibleMessageBounds(
          viewport.getBoundingClientRect(),
          bubbleBounds(messages),
          composer.getBoundingClientRect().top,
        ),
      );
    };
    const schedule = () => {
      if (!scheduled) scheduled = requestAnimationFrame(measure);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(viewport);
    resize.observe(messages);
    resize.observe(composer, { box: 'border-box' });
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
  }, [scroller, track, composerRef]);
}
