import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { t } from './locale.js';

const widthKey = 'hh.sessionListWidth';
const defaultWidth = 240;

export function SessionColumn({
  open,
  hidden,
  onInteractingChange,
  children,
}: {
  open: boolean;
  hidden: boolean;
  onInteractingChange(active: boolean): void;
  children: ReactNode;
}) {
  const column = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLDivElement>(null);
  const hover = useRef(false);
  const drag = useRef<{
    pointerId: number;
    x: number;
    start: number;
    previous: number;
    width: number;
  } | null>(null);
  const [resizing, setResizing] = useState(false);
  const [preferredWidth, setPreferredWidth] = useState(() => {
    const saved = Number(localStorage.getItem(widthKey));
    return Number.isFinite(saved) && saved >= 160 && saved <= 480 ? saved : defaultWidth;
  });
  const [maximum, setMaximum] = useState(480);
  const minimum = Math.min(200, maximum);
  const clamp = (value: number) => Math.round(Math.min(maximum, Math.max(minimum, value)));
  const width = clamp(preferredWidth);

  useLayoutEffect(() => {
    if (hidden) return;
    const update = () => {
      const available = window.innerWidth - column.current!.getBoundingClientRect().left;
      setMaximum(Math.min(480, Math.max(160, Math.floor(available / 2))));
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [hidden]);
  useEffect(() => {
    if (!open || hidden) {
      if (drag.current) setPreferredWidth(drag.current.previous);
      drag.current = null;
      hover.current = false;
      setResizing(false);
      onInteractingChange(false);
    }
  }, [open, hidden, onInteractingChange]);
  useEffect(() => () => onInteractingChange(false), [onInteractingChange]);

  function save(value: number) {
    setPreferredWidth(value);
    localStorage.setItem(widthKey, String(value));
  }
  function finish(commit: boolean) {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    if (handle.current?.hasPointerCapture(current.pointerId))
      handle.current.releasePointerCapture(current.pointerId);
    setResizing(false);
    if (commit) save(current.width);
    else setPreferredWidth(current.previous);
    onInteractingChange(hover.current || document.activeElement === handle.current);
  }

  return (
    <div
      ref={column}
      className={'session-column' + (open ? ' is-open' : '') + (resizing ? ' is-resizing' : '')}
      hidden={hidden}
      style={{ '--session-column-width': `${width}px` } as CSSProperties}
    >
      {children}
      {open && !hidden && (
        <div
          ref={handle}
          className="session-resize-handle"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t('desktop.sessions.resize')}
          aria-controls="session-list"
          aria-valuemin={minimum}
          aria-valuemax={maximum}
          aria-valuenow={width}
          title={t('desktop.sessions.resizeHint')}
          onMouseEnter={() => {
            hover.current = true;
            onInteractingChange(true);
          }}
          onMouseLeave={() => {
            hover.current = false;
            if (!drag.current && document.activeElement !== handle.current)
              onInteractingChange(false);
          }}
          onFocus={() => onInteractingChange(true)}
          onBlur={() => {
            if (!drag.current && !hover.current) onInteractingChange(false);
          }}
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary) return;
            event.preventDefault();
            event.currentTarget.focus({ preventScroll: true });
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = {
              pointerId: event.pointerId,
              x: event.clientX,
              start: column.current!.getBoundingClientRect().width,
              previous: preferredWidth,
              width,
            };
            setResizing(true);
            onInteractingChange(true);
          }}
          onPointerMove={(event) => {
            if (!drag.current) return;
            const next = clamp(drag.current.start + event.clientX - drag.current.x);
            drag.current.width = next;
            setPreferredWidth(next);
          }}
          onPointerUp={() => finish(true)}
          onPointerCancel={() => finish(false)}
          onLostPointerCapture={() => finish(false)}
          onDoubleClick={() => save(defaultWidth)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && drag.current) {
              event.preventDefault();
              event.stopPropagation();
              finish(false);
              return;
            }
            const step = event.shiftKey ? 50 : 10;
            const next =
              event.key === 'ArrowLeft'
                ? width - step
                : event.key === 'ArrowRight'
                  ? width + step
                  : event.key === 'Home'
                    ? minimum
                    : event.key === 'End'
                      ? maximum
                      : undefined;
            if (next !== undefined) {
              event.preventDefault();
              save(clamp(next));
            }
          }}
        />
      )}
    </div>
  );
}
