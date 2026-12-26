import { TextArea } from '@heroui/react/textarea';
import * as Popover from '@radix-ui/react-popover';
import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { t } from '../../../i18n/locale.js';
import { IconButton } from '../../../ui/components.js';
import type { DraftQuote, QuoteEntry } from './draft-quote.js';
import {
  layoutQuoteMarkers,
  nearbyQuoteMarker,
  quoteFirstLine,
  quoteGutter,
} from './quote-marker-layout.js';

const markerSize = 26;

export type QuoteEditor = { id: string; adding?: boolean };

export type QuoteControls = {
  entries: readonly QuoteEntry[];
  editing: QuoteEditor | undefined;
  edit: (next?: QuoteEditor) => void;
  remove: (item: DraftQuote) => void;
  change: (item: DraftQuote, comment: string) => void;
};

// DOM offsets distinguish repeated text and survive remounting a Markdown message.
function selectionRange(body: HTMLElement, item: DraftQuote) {
  if (!item.selection) return;
  const { start, end } = item.selection;
  const nodes = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0;
  while (nodes.nextNode()) {
    const node = nodes.currentNode as Text;
    const next = offset + node.length;
    if (start >= offset && start < next) range.setStart(node, start - offset);
    if (end <= next) {
      range.setEnd(node, end - offset);
      if (range.toString().replace(/\s/g, '') === item.preview.text.replace(/\s/g, ''))
        return range;
      return;
    }
    offset = next;
  }
}

// Count visual lines of whole messages without including block boxes or their blank space.
function* textRects(body: HTMLElement) {
  const nodes = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  while (nodes.nextNode()) {
    range.selectNodeContents(nodes.currentNode);
    yield* range.getClientRects();
  }
}

export function QuoteAnchors({
  body,
  controls,
}: {
  body: RefObject<HTMLDivElement | null>;
  controls: QuoteControls;
}) {
  const { entries, edit, change, remove } = controls;
  const editing = controls.editing?.id;
  const adding = controls.editing?.adding;
  const [hovered, setHovered] = useState<string>();
  const selections = useRef<(Range | undefined)[]>([]);
  const group = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const viewport = body.current?.closest<HTMLElement>('.messages');
  const padding = viewport && editing ? getComputedStyle(viewport) : undefined;
  const top = parseFloat(padding?.scrollPaddingTop ?? '0') || 0;
  const bottom = parseFloat(padding?.scrollPaddingBottom ?? '0') || 0;
  useLayoutEffect(() => {
    const el = body.current!,
      container = group.current!;
    const markers = container.querySelectorAll<HTMLElement>('.quote-marker');
    const anchors = container.querySelectorAll<HTMLElement>('.quote-origin');
    const bubble = el.closest<HTMLElement>('.bubble')!;
    const row = el.closest<HTMLElement>('.message-group')!;
    const list = el.closest<HTMLElement>('.messages')!;
    const ranges = entries.map(({ item }) => selectionRange(el, item));
    selections.current = ranges;
    function position() {
      const edge = row.getBoundingClientRect().right;
      const origin = container.getBoundingClientRect();
      const bounds = el.getBoundingClientRect();
      // Fit the markers into the existing margin without changing the selected text's width.
      const right = Math.min(edge + 14, list.getBoundingClientRect().right - 4);
      const available = right - bounds.right - 3;
      let whole: ReturnType<typeof quoteFirstLine> | undefined;
      const points = ranges.map((range) =>
        range ? quoteFirstLine(range.getClientRects()) : (whole ??= quoteFirstLine(textRects(el))),
      );
      const tops = points.map(({ first }) => (first?.top ?? bounds.top) - origin.top);
      // Keep the rightmost stack free when short and long quotes share a line.
      const reserved =
        points.length === 1
          ? 0
          : Math.max(
              markerSize + 2,
              Math.min(available, quoteGutter(points.length - 1, markerSize)),
            );
      const placed: { left: number; top: number }[] = [];
      const side: number[] = [];
      const positions = points.map(({ first, near }, index) => {
        const point =
          first && near
            ? nearbyQuoteMarker(first, markerSize, placed, right - reserved)
            : undefined;
        if (point) {
          placed.push(point);
          return { ...point, stacked: false };
        }
        side.push(index);
      });
      const layout = layoutQuoteMarkers(
        side.map((index) => tops[index]!),
        markerSize,
        available,
      );
      for (const { index, top, right: inset } of layout) {
        positions[side[index]!] = {
          top: origin.top + top,
          left: right - inset - markerSize,
          stacked: inset > 0,
        };
      }
      let overflow = 0;
      positions.forEach((position, index) => {
        const { top, left, stacked } = position!;
        const rect = points[index]!.first;
        markers[index]!.style.setProperty('--quote-marker-size', markerSize + 'px');
        markers[index]!.toggleAttribute('data-stacked', stacked);
        Object.assign(markers[index]!.style, {
          left: left - origin.left + 'px',
          top: top - origin.top + 'px',
        });
        overflow = Math.max(overflow, top + markerSize - origin.bottom);
        const anchorTop = Math.min(tops[index]!, top - origin.top);
        Object.assign(anchors[index]!.style, {
          left: (rect?.left ?? bounds.left) - origin.left + 'px',
          top: anchorTop + 'px',
          height: (rect ? rect.bottom - origin.top - anchorTop : 20) + 'px',
        });
      });
      bubble.style.setProperty('--quote-overflow', overflow + 'px');
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(el);
    observer.observe(row);
    observer.observe(list);
    el.addEventListener('scroll', position, true);
    return () => {
      observer.disconnect();
      bubble.style.removeProperty('--quote-overflow');
      el.removeEventListener('scroll', position, true);
    };
  }, [body, entries]);

  // Hover changes only the highlight. Keep the measured ranges and observers intact.
  const active = hovered ?? editing;
  useLayoutEffect(() => {
    if (!CSS.highlights) return;
    const highlights = selections.current.map((range, index) => {
      if (!range) return;
      const name = entries[index]!.item.localId === active ? 'quote-current' : 'quote-selection';
      if (!CSS.highlights.has(name)) CSS.highlights.set(name, new Highlight());
      const highlight = CSS.highlights.get(name)!;
      highlight.add(range);
      return () => {
        highlight.delete(range);
        if (!highlight.size) CSS.highlights.delete(name);
      };
    });
    return () => highlights.forEach((remove) => remove?.());
  }, [entries, active]);

  useLayoutEffect(() => {
    if (!editing || !viewport) return;
    const marker = group.current?.querySelector<HTMLElement>('.quote-marker[aria-expanded="true"]');
    if (!marker) return;
    const bounds = viewport.getBoundingClientRect();
    const rect = marker.getBoundingClientRect();
    if (rect.top < bounds.top + top || rect.bottom > bounds.bottom - bottom)
      marker.scrollIntoView({ block: 'center', behavior: 'instant' });
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry && !entry.isIntersecting) edit();
      },
      { root: viewport, rootMargin: `-${top}px 0px -${bottom}px` },
    );
    observer.observe(marker);
    return () => observer.disconnect();
  }, [editing, viewport, edit, top, bottom]);

  function confirm(item: DraftQuote) {
    const comment = input.current!.value;
    if (comment !== (item.preview.comment ?? '')) change(item, comment);
    edit();
  }

  return (
    <div ref={group} className="quote-anchors">
      {entries.map(({ item, index }) => (
        <Popover.Root
          key={item.localId}
          open={editing === item.localId}
          onOpenChange={() => edit()}
        >
          <Popover.Anchor className="quote-origin" aria-hidden="true" />
          <button
            type="button"
            aria-expanded={editing === item.localId}
            aria-haspopup="dialog"
            onPointerEnter={() => setHovered(item.localId)}
            onPointerLeave={() => setHovered(undefined)}
            onClick={() => edit(editing === item.localId ? undefined : { id: item.localId })}
            className="quote-marker"
            data-draft-quote={item.localId}
            aria-label={t('desktop.quotes.editNumber', { number: index + 1 })}
          >
            {index + 1}
          </button>
          <Popover.Portal>
            <Popover.Content
              data-overlay-surface
              className={adding ? 'quote-editor' : 'quote-editor expanded'}
              side="top"
              sideOffset={8}
              collisionBoundary={viewport ?? null}
              collisionPadding={{
                top: top + 6,
                bottom: bottom + 6,
                left: 10,
                right: quoteGutter(entries.length, markerSize) + 6,
              }}
              hideWhenDetached
              aria-label={t('desktop.quotes.editComment')}
              onInteractOutside={(event) => {
                if (
                  (event.target as HTMLElement)
                    .closest?.('.quote-marker')
                    ?.getAttribute('data-draft-quote') === item.localId
                )
                  event.preventDefault();
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                if (document.activeElement === document.body) {
                  group.current
                    ?.querySelector<HTMLElement>(`[data-draft-quote="${item.localId}"]`)
                    ?.focus({ preventScroll: true });
                }
              }}
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                const field = input.current!;
                field.focus({ preventScroll: true });
                field.setSelectionRange(field.value.length, field.value.length);
              }}
            >
              <TextArea
                ref={input}
                rows={1}
                placeholder={t('desktop.quotes.placeholder')}
                aria-label={t('desktop.quotes.addComment')}
                defaultValue={item.preview.comment ?? ''}
                onChange={(event) => {
                  if (adding) change(item, event.currentTarget.value);
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing &&
                    event.keyCode !== 229
                  ) {
                    event.preventDefault();
                    confirm(item);
                  }
                }}
              />
              {adding ? (
                <IconButton
                  icon="check"
                  label={t('desktop.quotes.done')}
                  onClick={() => confirm(item)}
                />
              ) : (
                <div className="quote-editor-actions">
                  <IconButton
                    icon="trash"
                    label={t('desktop.quotes.remove')}
                    onClick={() => remove(item)}
                  />
                  <Popover.Close className="pill">{t('desktop.action.cancel')}</Popover.Close>
                  <button type="button" className="pill primary" onClick={() => confirm(item)}>
                    {t('desktop.action.save')}
                  </button>
                </div>
              )}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      ))}
    </div>
  );
}
