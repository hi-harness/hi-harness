import { createRef, type RefObject } from 'react';
import type { View } from 'react-native';

// MessageList uses a ScrollView, so even images far outside the viewport are mounted.
// Measure relative to its content only when layout changes, never on individual scroll events.
export function createImageViewport() {
  const content = createRef<View>();
  let top = 0;
  let height = 0;
  const observers = new Map<View, { measure(): void; update(): void }>();

  function observe(view: View, onChange: (visible: boolean) => void) {
    let frame: { y: number; height: number } | undefined;
    let visible = false;
    const update = () => {
      if (!frame) return;
      const next = height > 0 && frame.y < top + height && frame.y + frame.height > top;
      if (next === visible) return;
      visible = next;
      onChange(next);
    };
    const measure = () => {
      if (!content.current) return;
      view.measureLayout(content.current, (_, y, _width, h) => {
        if (observers.get(view)?.update !== update) return;
        frame = { y, height: h };
        update();
      });
    };
    observers.set(view, { measure, update });
    measure();
    return () => {
      observers.delete(view);
    };
  }

  return {
    // React Native's innerViewRef declaration omits the unmounted null state.
    innerViewRef: content as RefObject<View>,
    observe,
    layout() {
      for (const observer of observers.values()) observer.measure();
    },
    scroll(viewport: { top: number; height: number }) {
      ({ top, height } = viewport);
      for (const observer of observers.values()) observer.update();
    },
  };
}

export type ChatImageScope = {
  conversationId: string;
  viewport: ReturnType<typeof createImageViewport>;
};
