import {
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../../ui/components.js';
import { t } from '../../../i18n/locale.js';
import { chatReadingArea, chatTargetScrollTop } from '../chat-scroll.js';
import type { DraftQuote } from '../composer-draft.js';

export type QuoteFocus = { item: DraftQuote; readOnly: boolean };
export type QuoteControls = {
  emptyBodyIds: ReadonlySet<string>;
  items: readonly DraftQuote[];
  focus: QuoteFocus | undefined;
  close: () => void;
  edit: (item: DraftQuote) => void;
  remove: (item: DraftQuote) => void;
  change: (item: DraftQuote, text: string) => void;
};

type Fragment = { range: Range; viewport: HTMLElement | null };

// History has no selection offset. Ambiguous text can only identify the message.
function uniqueMatch(text: string, snippet: string) {
  const start = text.indexOf(snippet);
  return start >= 0 && text.indexOf(snippet, start + 1) < 0 ? start : -1;
}

// Keep offsets local. Match across inline formatting and paragraph breaks without
// changing the DOM or the text the user selected for the request.
function selectedRanges(body: HTMLElement, item: DraftQuote): Fragment[] {
  const walk = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const parts: { node: Node; start: number; end: number }[] = [];
  let raw = '';
  while (walk.nextNode()) {
    const node = walk.currentNode;
    const start = raw.length;
    raw += node.textContent ?? '';
    parts.push({ node, start, end: raw.length });
  }
  let start = item.offset ?? uniqueMatch(raw, item.text),
    end = start + item.text.length;
  if (start < 0 || raw.slice(start, end) !== item.text) {
    const compact = item.text.replace(/\s/g, '');
    const offsets: number[] = [];
    const text = raw
      .replace(/\S/g, (c, i) => {
        offsets.push(i);
        return c;
      })
      .replace(/\s/g, '');
    const preferred = item.offset === undefined ? -1 : offsets.findIndex((n) => n >= item.offset!);
    const i =
      preferred >= 0 && text.startsWith(compact, preferred)
        ? preferred
        : uniqueMatch(text, compact);
    if (i < 0 || !compact) return [];
    start = offsets[i]!;
    end = offsets[i + compact.length - 1]! + 1;
  }
  // A selection can span prose and independently scrolling Markdown blocks.
  const ranges: Fragment[] = [];
  for (const part of parts) {
    if (part.start >= end) break;
    if (part.end <= start) continue;
    const viewport = part.node.parentElement!.closest<HTMLElement>(
      '.code-block pre, .markdown-table, .katex-display',
    );
    let current = ranges.at(-1);
    if (!current || current.viewport !== viewport) {
      current = { range: document.createRange(), viewport };
      current.range.setStart(part.node, Math.max(0, start - part.start));
      ranges.push(current);
    }
    current.range.setEnd(part.node, Math.min(end, part.end) - part.start);
  }
  return ranges;
}

function endsMidLine(body: HTMLElement, range: Range) {
  const rest = document.createRange();
  rest.selectNodeContents(body);
  rest.setStart(range.endContainer, range.endOffset);
  const next = Array.from(rest.getClientRects()).find((r) => r.width > 0);
  const end = Array.from(range.getClientRects()).at(-1);
  return next && end && Math.abs(next.top - end.top) < 3;
}

type Box = { left: number; top: number; width: number; height: number };
function selectionBoxes(ranges: Fragment[], origin: DOMRect) {
  const boxes: Box[] = [];
  for (const { range, viewport } of ranges) {
    const clip = viewport?.getBoundingClientRect();
    for (const r of range.getClientRects()) {
      const left = clip ? Math.max(r.left, clip.left) : r.left;
      const right = clip ? Math.min(r.right, clip.right) : r.right;
      const top = clip ? Math.max(r.top, clip.top) : r.top;
      const bottom = clip ? Math.min(r.bottom, clip.bottom) : r.bottom;
      if (right > left && bottom > top) {
        boxes.push({
          left: left - origin.left,
          top: top - origin.top,
          width: right - left,
          height: bottom - top,
        });
      }
    }
  }
  return boxes;
}

type Mark = {
  item: DraftQuote;
  index: number;
  boxes: Box[];
  left: number;
  top: number;
  minHeight: number | undefined;
};
export function QuoteAnchors({
  body,
  messageId,
  controls,
}: {
  body: RefObject<HTMLDivElement | null>;
  messageId: string;
  controls: QuoteControls;
}) {
  const { items, focus, close, edit, remove, change } = controls;
  const [marks, setMarks] = useState<Mark[]>([]);
  const active = focus?.item.messageId === messageId ? focus : undefined;
  const selected = active?.item;
  const lastFocus = useRef<QuoteFocus | undefined>(undefined);
  const closeEditor = useEffectEvent(close);

  useLayoutEffect(() => {
    const el = body.current!,
      container = el.parentElement!;
    const entries = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.messageId === messageId);
    if (active?.readOnly) entries.push({ item: active.item, index: -1 });
    const selections = new Map<DraftQuote, { ranges: Fragment[]; midLine: boolean }>();
    function refresh() {
      selections.clear();
      for (const { item } of entries) {
        if (item.mode !== 'selection') continue;
        const ranges = selectedRanges(el, item);
        const target = ranges.at(-1);
        if (!target) continue;
        const { viewport, range } = target;
        // Reveal a newly requested quote once. Manual scrolling must not snap back.
        if (viewport && item === selected && lastFocus.current !== active) {
          const bounds = viewport.getBoundingClientRect();
          const end = Array.from(range.getClientRects()).at(-1);
          if (end && (end.right <= bounds.left || end.left >= bounds.right))
            viewport.scrollLeft += (end.left + end.right - bounds.left - bounds.right) / 2;
        }
        selections.set(item, { ranges, midLine: Boolean(endsMidLine(el, range)) });
      }
      measure();
    }
    function measure() {
      if (!el.isConnected) return;
      const origin = container.getBoundingClientRect(),
        actions = container.querySelector('.message-actions')?.getBoundingClientRect();
      const edge =
        (el.closest('.messages')?.getBoundingClientRect().right ?? innerWidth) - origin.left - 20;
      const all: Mark[] = [];
      for (const { item, index } of entries) {
        const selection = selections.get(item);
        const boxes = selection ? selectionBoxes(selection.ranges, origin) : [];
        const end = boxes.at(-1);
        if (selection && !end) {
          // Do not reopen the editor and steal focus when the text scrolls back.
          if (item.localId && item.localId === selected?.localId && !active?.readOnly)
            closeEditor();
          continue;
        }
        let left = end ? end.left + end.width + 5 : (actions ? actions.right - origin.left : 0) + 6;
        // Leave room for the following character when the selection ends mid-line.
        let top = end
          ? end.top - (selection?.midLine ? 13 : 6)
          : actions
            ? actions.bottom - origin.top - 18
            : origin.height;
        left = Math.min(left, edge);
        while (all.some((m) => Math.abs(m.left - left) < 17 && Math.abs(m.top - top) < 15)) {
          if (left + 18 > edge) {
            left = Math.min(edge, end?.left ?? 0);
            top -= 17;
          } else left += 18;
        }
        // Keep the editor clear of both the raised marker and the selected line.
        const minHeight = end ? end.top + end.height - top : undefined;
        all.push({ item, index, boxes, left, top, minHeight });
      }
      setMarks(all);
    }
    // Scroll does not bubble. Only remeasure this message, reusing its live DOM ranges.
    let frame = 0;
    function onScroll() {
      if (frame || !selections.size) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    }
    refresh();
    const observer = new ResizeObserver(refresh);
    observer.observe(el);
    observer.observe(container);
    window.addEventListener('resize', refresh);
    el.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', refresh);
      el.removeEventListener('scroll', onScroll, true);
    };
  }, [items, active, body, messageId]);
  const mark = marks.find(
    (m) => m.item === selected || (selected?.localId && m.item.localId === selected.localId),
  );
  // Marks update after layout. Feeding their previous text back to the textarea cancels IME composition.
  const editing =
    !active?.readOnly && selected?.localId
      ? items.find((item) => item.localId === selected.localId)
      : undefined;
  const anchor = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const node = anchor.current;
    if (!node || !focus || !mark || lastFocus.current === focus) return;
    lastFocus.current = focus;
    const view = node.closest<HTMLElement>('.messages')!;
    const area = chatReadingArea(view);
    const target =
      focus.readOnly && !mark.boxes.length
        ? (node.closest<HTMLElement>('[data-chat-message]') ?? body.current!.parentElement!)
        : node;
    if (target !== node) target.focus({ preventScroll: true });
    const rect = target.getBoundingClientRect();
    if (rect.top < area.top + 12 || rect.bottom > area.bottom - 12) {
      view.scrollTop = chatTargetScrollTop(view, target, 'center', area);
    }
  }, [mark, focus, body]);
  return (
    <>
      {marks.map((m) => (
        <span key={m.item.localId ?? m.index} className="quote-anchor">
          {m.boxes.map((box, j) => (
            <span
              key={j}
              className={'quote-highlight' + (m === mark ? ' current' : '')}
              style={box}
            />
          ))}
          <span
            ref={m === mark ? anchor : undefined}
            className={m === mark ? 'quote-target' : 'quote-point'}
            style={{ left: m.left, top: m.top, minHeight: m.minHeight }}
          >
            {m.index >= 0 ? (
              <button
                className="quote-marker"
                type="button"
                aria-label={t('desktop.quotes.editNumber', { number: m.index + 1 })}
                onClick={() => edit(m.item)}
              >
                {m.index + 1}
              </button>
            ) : (
              <span className="quote-locator" aria-hidden="true" />
            )}
          </span>
        </span>
      ))}
      {mark && editing && (
        <QuoteEditor
          key={editing.localId}
          item={editing}
          anchor={anchor}
          close={close}
          remove={remove}
          change={change}
        />
      )}
    </>
  );
}

function QuoteEditor({
  item,
  anchor,
  close,
  remove,
  change,
}: { item: DraftQuote; anchor: RefObject<HTMLSpanElement | null> } & Pick<
  QuoteControls,
  'close' | 'remove' | 'change'
>) {
  const editor = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const focused = useRef(false);
  const position = useCallback(() => {
    const el = editor.current,
      node = anchor.current;
    if (!el || !node?.isConnected) return;
    const rect = node.getBoundingClientRect();
    const area = chatReadingArea(node.closest<HTMLElement>('.messages')!);
    const above = rect.top - area.top - 6;
    const below = area.bottom - rect.bottom - 6;
    const space = Math.max(above, below);
    if (rect.bottom <= area.top || rect.top >= area.bottom || space <= 0) {
      el.style.visibility = 'hidden';
      return;
    }
    const width = Math.min(304, area.width - 16);
    const left = Math.max(area.left + 8, Math.min(rect.left - 12, area.right - width - 8));
    const height = Math.min(el.offsetHeight, space);
    const top = below >= height ? rect.bottom + 6 : rect.top - height - 6;
    Object.assign(el.style, {
      width: width + 'px',
      left: left + 'px',
      top: top + 'px',
      maxHeight: space + 'px',
      visibility: 'visible',
    });
    // The parent may scroll the marker into view after this editor mounts.
    if (!focused.current) {
      focused.current = true;
      input.current?.focus({ preventScroll: true });
    }
  }, [anchor]);
  // A scroll event precedes React's commit of the new marker coordinates.
  useLayoutEffect(position);
  useLayoutEffect(() => {
    const el = editor.current!,
      node = anchor.current!;
    const observer = new ResizeObserver(position);
    observer.observe(el);
    observer.observe(node.closest('.messages')!);
    window.addEventListener('scroll', position, true);
    window.addEventListener('resize', position);
    function outside(e: Event) {
      if (!el.contains(e.target as Node) && !node.contains(e.target as Node)) close();
    }
    document.addEventListener('pointerdown', outside);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', position, true);
      window.removeEventListener('resize', position);
      document.removeEventListener('pointerdown', outside);
    };
  }, [anchor, close, position]);
  useLayoutEffect(() => {
    const el = input.current!;
    el.style.height = 'auto';
    el.style.height = Math.min(130, el.scrollHeight) + 'px';
  }, [item.comment]);
  function finish() {
    close();
    anchor.current?.querySelector('button')?.focus({ preventScroll: true });
  }
  return createPortal(
    <div
      ref={editor}
      data-overlay-surface
      className="quote-editor"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (
          e.key === 'Escape' ||
          (e.target === input.current && e.key === 'Enter' && !e.shiftKey)
        ) {
          e.preventDefault();
          e.stopPropagation();
          finish();
        }
      }}
    >
      <textarea
        ref={input}
        rows={1}
        aria-label={t('desktop.quotes.comment')}
        placeholder={t('desktop.quotes.placeholder')}
        value={item.comment ?? ''}
        onChange={(e) => change(item, e.target.value)}
      />
      <div className="quote-tools">
        <button
          type="button"
          className="quote-remove"
          aria-label={t('desktop.quotes.remove')}
          onClick={() => remove(item)}
        >
          <Icon name="trash" />
        </button>
        <button
          type="button"
          className="quote-done"
          aria-label={t('desktop.quotes.done')}
          onClick={finish}
        >
          <Icon name="check" />
        </button>
      </div>
    </div>,
    document.body,
  );
}
