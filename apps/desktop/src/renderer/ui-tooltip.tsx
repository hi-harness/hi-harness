import { useLayoutEffect, useRef, useState, type HTMLAttributes } from 'react';
import './ui-tooltip.css';

export type UiTooltipProps = HTMLAttributes<HTMLElement> & {
  as?: 'span' | 'div';
  wrap?: boolean;
};

/** 共用提示外观；沿用调用处的定位、显示和可访问性。 */
export function UiTooltip({
  as: Element = 'span',
  wrap = false,
  className = '',
  children,
  ...props
}: UiTooltipProps) {
  const element = useRef<HTMLElement | null>(null);
  const [multiline, setMultiline] = useState(false);

  useLayoutEffect(() => {
    if (!wrap) return;
    const surface = element.current;
    if (!surface) return;
    const measure = () => {
      const lines: Array<{ top: number; bottom: number }> = [];
      const walker = surface.ownerDocument.createTreeWalker(surface, NodeFilter.SHOW_TEXT);
      let text = walker.nextNode();
      let multiple = false;
      while (text && !multiple) {
        if (text.textContent?.trim()) {
          const range = surface.ownerDocument.createRange();
          range.selectNodeContents(text);
          for (const rect of range.getClientRects()) {
            if (!rect.width || !rect.height) continue;
            // 同行的不同字号/粗细文本矩形会重叠；不能把每个 span 都算作新行。
            const sameLine = lines.some(
              (line) => Math.min(line.bottom, rect.bottom) > Math.max(line.top, rect.top),
            );
            if (!sameLine) lines.push({ top: rect.top, bottom: rect.bottom });
            if (lines.length > 1) {
              multiple = true;
              break;
            }
          }
        }
        text = walker.nextNode();
      }
      setMultiline(multiple);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(surface);
    return () => observer.disconnect();
  }, [children, wrap]);

  return (
    <Element
      {...props}
      ref={(node: HTMLDivElement | HTMLSpanElement | null) => {
        element.current = node;
      }}
      className={`hh-tooltip ${className}`.trim()}
      data-wrap={wrap || undefined}
      data-multiline={wrap && multiline ? 'true' : undefined}
    >
      {children}
    </Element>
  );
}
