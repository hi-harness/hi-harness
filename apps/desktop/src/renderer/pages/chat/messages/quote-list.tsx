import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MessageQuote } from '@hi-harness/contracts';
import { Icon } from '../../../ui/components.js';
import { t } from '../../../i18n/locale.js';
import { attachmentSummary } from '../attachments.js';
import { quotePreviewText } from './message-references.js';
import './quote-list.css';

export function QuoteList({
  items,
  sidechatDraft,
  emptyBodyIds,
  onOpen,
  onRemove,
}: {
  items: readonly MessageQuote[];
  sidechatDraft?: boolean;
  emptyBodyIds: ReadonlySet<string>;
  onOpen: (item: MessageQuote) => void;
  onRemove?: (item: MessageQuote) => void;
}) {
  const button = useRef<HTMLButtonElement>(null),
    panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (!open) return;
    const a = button.current!,
      p = panel.current!;
    function position() {
      if (!a.isConnected) return;
      const anchor =
        (onRemove ? a.closest('.composer') : a)?.getBoundingClientRect() ??
        a.getBoundingClientRect();
      const bounds = a.closest('.chat-view')!.getBoundingClientRect();
      const left = Math.max(8, bounds.left + 8),
        right = Math.min(innerWidth - 8, bounds.right - 8);
      const width = Math.min(368, right - left);
      const above = !!onRemove || anchor.top > innerHeight - anchor.bottom;
      Object.assign(p.style, {
        width: width + 'px',
        left: Math.max(left, Math.min(anchor.left, right - width)) + 'px',
        maxHeight: Math.min(580, above ? anchor.top - 16 : innerHeight - anchor.bottom - 16) + 'px',
        top: above ? 'auto' : anchor.bottom + 8 + 'px',
        bottom: above ? innerHeight - anchor.top + 8 + 'px' : 'auto',
      });
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(a.closest('.chat-view')!);
    window.addEventListener('scroll', position, true);
    window.addEventListener('resize', position);
    function outside(event: Event) {
      if (!a.contains(event.target as Node) && !p.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', outside);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', position, true);
      window.removeEventListener('resize', position);
      document.removeEventListener('pointerdown', outside);
    };
  }, [open, onRemove]);
  useEffect(() => {
    if (open && button.current?.matches(':focus-visible'))
      panel.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [open]);
  const count =
    items.length === 1
      ? t('desktop.quotes.one')
      : t('desktop.quotes.count', { count: items.length });
  function show(item: MessageQuote) {
    setOpen(false);
    onOpen(item);
  }
  return (
    <>
      <button
        type="button"
        ref={button}
        className="quote-count"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen(!open)}
      >
        <Icon name="reply" />
        {count}
        <Icon name="chevron" />
      </button>
      {open &&
        createPortal(
          <div
            data-overlay-surface
            ref={panel}
            className="quote-list"
            role="dialog"
            aria-label={count}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setOpen(false);
                button.current?.focus({ preventScroll: true });
              }
            }}
            onBlur={(e) => {
              if (
                e.relatedTarget &&
                !e.currentTarget.contains(e.relatedTarget) &&
                e.relatedTarget !== button.current
              )
                setOpen(false);
            }}
          >
            {items.map((item, i) => (
              <div key={i} className="quote-list-entry">
                <button
                  type="button"
                  className="quote-open"
                  onClick={() => {
                    if (window.getSelection()?.isCollapsed !== false) show(item);
                  }}
                >
                  <span className="quote-caption">
                    {t(
                      item.mode === 'selection'
                        ? 'desktop.quotes.selected'
                        : 'desktop.quotes.whole',
                    )}
                  </span>
                  <span className="quote-content">
                    {attachmentSummary(quotePreviewText(item, emptyBodyIds, sidechatDraft))}
                  </span>
                  {item.comment && (
                    <>
                      <span className="quote-caption">{t('desktop.quotes.comment')}</span>
                      <span className="quote-content">{item.comment}</span>
                    </>
                  )}
                </button>
                {onRemove && (
                  <div className="quote-tools">
                    <button
                      type="button"
                      className="quote-edit"
                      aria-label={t('desktop.quotes.edit')}
                      onClick={() => show(item)}
                    >
                      <Icon name="edit" />
                    </button>
                    <button
                      type="button"
                      className="quote-remove"
                      aria-label={t('desktop.quotes.remove')}
                      onClick={() => onRemove(item)}
                    >
                      <Icon name="trash" />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
