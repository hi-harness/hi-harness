import { SpeechOutput } from '../speech-output.js';
import { FeedbackToast } from '../../../ui/result-toast.js';
import { OverlayPresence } from '../../../ui/overlay-presence.js';
import { desktopBridge, installedWindows, windowsHost } from '../../../host/desktop-bridge.js';
import { desktopLanguage, t } from '../../../i18n/locale.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { readMessageQuotes } from '@hi-harness/contracts';
import type { ChatMessage, MessageQuote, MessageQuoteInput } from '@hi-harness/contracts';
import { Icon } from '../../../ui/components.js';
import { desktopIdentity } from '../../../host/account-client.js';
import { attachmentRequest } from '../attachments.js';
import { messageClipboardText } from './message-references.js';
import { messageTime } from './message-time.js';
import { EventReference } from '../event-reference.js';
import { UiTooltip } from '../../../ui/ui-tooltip.js';
import './message-quote.css';

import { QuoteList } from './quote-list.js';
import { QuoteAnchors, type QuoteControls } from './quote-anchors.js';

export function QuotableMessage({
  message,
  conversationId,
  enabled,
  quotable,
  onQuote,
  controls,
  onJump,
  onAddFile,
  footer,
  extraAction,
  children,
}: {
  message: ChatMessage;
  conversationId?: string | undefined;
  /** Copy, speech, time and the context menu. */
  enabled: boolean;
  /** Adding the message or a selection to the composer. Implies `enabled`. */
  quotable: boolean;
  controls: QuoteControls;
  onQuote: (quote: MessageQuoteInput, offset?: number) => void;
  onJump: (quote: MessageQuote) => void;
  onAddFile?: ((path: string) => void) | undefined;
  footer?: ReactNode;
  extraAction?: ReactNode;
  children: ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    keyboard: boolean;
    image?: { path: string; messageImage: boolean } | undefined;
    file?: string | undefined;
  }>();
  const [fileError, setFileError] = useState('');
  const contextMenu = useRef<HTMLDivElement>(null);
  const menuOrigin = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!menu) return;
    const items = () =>
      Array.from(
        contextMenu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [],
      );
    if (menu.keyboard) items()[0]?.focus({ preventScroll: true });
    const dismiss = (event: Event) => {
      if (!contextMenu.current?.contains(event.target as Node)) setMenu(undefined);
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (contextMenu.current?.contains(document.activeElement)) {
          menuOrigin.current?.focus({ preventScroll: true });
        }
        setMenu(undefined);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const buttons = items();
      if (!buttons.length) return;
      const current = buttons.findIndex((button) => button === document.activeElement);
      const positions = {
        Home: 0,
        End: buttons.length - 1,
        ArrowDown: (current + 1) % buttons.length,
        ArrowUp: current <= 0 ? buttons.length - 1 : current - 1,
      } as const;
      event.preventDefault();
      buttons[positions[event.key as keyof typeof positions]]?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', keyDown);
    window.addEventListener('scroll', dismiss, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', keyDown);
      window.removeEventListener('scroll', dismiss, true);
    };
  }, [menu]);

  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const quoteLabel = t('desktop.quotes.quoteMessage');
  const copyTextLabel = t('desktop.quotes.copyText');
  const copyLabel =
    copyState === 'copied'
      ? t('desktop.quotes.messageCopied')
      : copyState === 'failed'
        ? t('desktop.quotes.copyFailed')
        : copyTextLabel;
  useEffect(() => {
    if (copyState === 'idle') return;
    const timer = setTimeout(() => setCopyState('idle'), 1800);
    return () => clearTimeout(timer);
  }, [copyState]);
  async function copy() {
    try {
      const bridge = desktopBridge();
      const text = messageClipboardText(message);
      if (bridge)
        await bridge.postMessage({ method: 'copyText', text, identity: desktopIdentity() });
      else await navigator.clipboard.writeText(text);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }
  const [selection, setSelection] = useState<{
    text: string;
    offset: number;
    x: number;
    y: number;
  }>();
  const selectionDrag = useRef<AbortController | null>(null);
  useEffect(() => {
    const dismiss = () => setSelection(undefined);
    const changed = () => {
      const current = window.getSelection();
      if (
        current?.isCollapsed ||
        !body.current?.contains(current?.anchorNode ?? null) ||
        !body.current.contains(current?.focusNode ?? null)
      )
        dismiss();
    };
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    document.addEventListener('selectionchange', changed);
    return () => {
      selectionDrag.current?.abort();
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
      document.removeEventListener('selectionchange', changed);
    };
  }, [message.id, quotable]);
  // The selection can end inside the text even when the mouse is released in the bubble padding.
  function trackSelectionDrag() {
    const drag = new AbortController();
    selectionDrag.current = drag;
    const cancel = () => {
      drag.abort();
      selectionDrag.current = null;
    };
    const options = { capture: true, signal: drag.signal };
    window.addEventListener('blur', cancel, { signal: drag.signal });
    document.addEventListener('mousedown', cancel, options);
    document.addEventListener('dragstart', cancel, options);
    document.addEventListener(
      'mouseup',
      (event) => {
        cancel();
        if (event.button === 0 && !body.current?.contains(event.target as Node)) captureSelection();
      },
      options,
    );
  }
  function captureSelection() {
    const current = window.getSelection(),
      el = body.current;
    if (
      !quotable ||
      !el ||
      !current?.rangeCount ||
      current.isCollapsed ||
      !el.contains(current.anchorNode) ||
      !el.contains(current.focusNode) ||
      !current.toString().trim()
    ) {
      setSelection(undefined);
      return;
    }
    const range = current.getRangeAt(0),
      prefix = document.createRange();
    prefix.selectNodeContents(el);
    prefix.setEnd(range.startContainer, range.startOffset);
    const viewport = el.closest('.messages')?.getBoundingClientRect();
    const top = Math.max(8, viewport?.top ?? 0);
    const bottom = Math.min(window.innerHeight, viewport?.bottom ?? window.innerHeight);
    const rect =
      Array.from(range.getClientRects()).find(
        (r) => r.bottom > top && r.top < bottom && r.width > 0,
      ) ?? range.getBoundingClientRect();
    setSelection({
      text: current.toString(),
      offset: prefix.toString().length,
      x: Math.min(Math.max(8, rect.left + rect.width / 2 - 45), window.innerWidth - 134),
      y: Math.max(top, Math.min(rect.top - 36, bottom - 36)),
    });
  }
  function quote(input: MessageQuoteInput) {
    setMenu(undefined);
    setSelection(undefined);
    const current = window.getSelection();
    if (current && body.current?.contains(current.anchorNode)) current.removeAllRanges();
    onQuote(input, input.mode === 'selection' ? selection?.offset : undefined);
  }
  function openContextMenu(target: Element, x: number, y: number, keyboard: boolean) {
    const image = target.closest<HTMLElement>('[data-image-path]');
    const file = target.closest<HTMLElement>('[data-file-path]')?.dataset.filePath;
    menuOrigin.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFileError('');
    setMenu({
      x: Math.min(x, window.innerWidth - 180),
      y: Math.max(8, Math.min(y, window.innerHeight - (file ? 240 : image ? 190 : 150))),
      keyboard,
      image: image?.dataset.imagePath
        ? { path: image.dataset.imagePath, messageImage: image.dataset.messageImage === 'true' }
        : undefined,
      file,
    });
  }
  return (
    <div
      className="quotable-message"
      onKeyDown={(event) => {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        const target = event.target;
        if (!enabled || !(target instanceof Element) || contextMenu.current?.contains(target))
          return;
        event.preventDefault();
        const rect = target.getBoundingClientRect();
        openContextMenu(target, rect.left, rect.bottom, true);
      }}
    >
      {readMessageQuotes(message).length > 0 && (
        <QuoteList
          key={message.id}
          items={readMessageQuotes(message)}
          emptyBodyIds={controls.emptyBodyIds}
          onOpen={onJump}
        />
      )}
      <div
        ref={body}
        onContextMenu={(event) => {
          if (!enabled) return;
          event.preventDefault();
          const target = event.target instanceof Element ? event.target : event.currentTarget;
          openContextMenu(target, event.clientX, event.clientY, false);
        }}
        className="quotable-message-body"
        onMouseDown={(event) => {
          if (quotable && event.button === 0) trackSelectionDrag();
        }}
        onMouseUp={captureSelection}
        onKeyUp={(event) => {
          if (event.shiftKey) captureSelection();
        }}
      >
        {children}
      </div>
      {message.eventReference && <EventReference reference={message.eventReference} />}
      {footer}
      {enabled && (
        <div className="message-actions" aria-label={t('desktop.quotes.messageActions')}>
          {message.role === 'assistant' && (
            <SpeechOutput
              text={message.text}
              getText={() => body.current?.innerText || message.text}
            />
          )}
          <time
            className="message-action-time"
            dateTime={message.createdAt}
            data-ui-tooltip={new Date(message.createdAt).toLocaleString(desktopLanguage(), {
              hourCycle: 'h23',
            })}
          >
            {messageTime(message.createdAt)}
          </time>
          {quotable && (
            <button
              type="button"
              className="quote-icon-button"
              aria-label={quoteLabel}
              onClick={() => quote({ mode: 'message', messageId: message.id })}
            >
              <Icon name="reply" />
              <UiTooltip className="hh-inline-tooltip" aria-hidden="true">
                {quoteLabel}
              </UiTooltip>
            </button>
          )}
          <button
            type="button"
            className="quote-icon-button"
            aria-label={copyLabel}
            onClick={() => void copy()}
          >
            <Icon
              name={copyState === 'copied' ? 'check' : copyState === 'failed' ? 'close' : 'copy'}
            />
            <UiTooltip className="hh-inline-tooltip" aria-hidden="true">
              {copyLabel}
            </UiTooltip>
          </button>
          {extraAction}
        </div>
      )}
      {(controls.items.some((q) => q.messageId === message.id) ||
        controls.focus?.item.messageId === message.id) && (
        <QuoteAnchors body={body} messageId={message.id} controls={controls} />
      )}
      <OverlayPresence>
        {menu && (
          <div
            data-overlay-surface
            ref={contextMenu}
            className="message-context-menu"
            role="menu"
            style={{ left: menu.x, top: menu.y }}
          >
            {menu.file && (desktopBridge() || installedWindows()) && (
              <>
                {(
                  [
                    [t('desktop.quotes.open'), 'openLocalFile', 'file'],
                    [t('desktop.quotes.openFolder'), 'revealLocalFile', 'folder'],
                  ] as const
                ).map(([label, method, icon]) => (
                  <button
                    key={method}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      void attachmentRequest(method, { path: menu.file, conversationId }).catch(
                        () => setFileError(t('desktop.quotes.openFailed')),
                      );
                      setMenu(undefined);
                    }}
                  >
                    <Icon name={icon} />
                    {label}
                  </button>
                ))}
              </>
            )}
            {(menu.file || menu.image) && onAddFile && (desktopBridge() || windowsHost()) && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onAddFile((menu.file || menu.image?.path)!);
                  setMenu(undefined);
                }}
              >
                <Icon name="paperclip" />
                {t('desktop.quotes.addToChat')}
              </button>
            )}
            {quotable && (
              <button
                type="button"
                role="menuitem"
                onClick={() => quote({ mode: 'message', messageId: message.id })}
              >
                <Icon name="reply" />
                {quoteLabel}
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                if (menu.image)
                  void attachmentRequest(
                    menu.image.messageImage ? 'copyMessageImage' : 'copyImage',
                    {
                      path: menu.image.path,
                      conversationId,
                    },
                  ).then(
                    () => setCopyState('copied'),
                    () => setCopyState('failed'),
                  );
                else void copy();
                setMenu(undefined);
              }}
            >
              <Icon name="copy" />
              {menu.image ? t('desktop.quotes.copyImage') : copyTextLabel}
            </button>
            {menu.image && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const image = menu.image;
                  if (!image) return;
                  if (windowsHost())
                    body.current
                      ?.querySelector<HTMLButtonElement>(
                        `button[data-image-path="${CSS.escape(image.path)}"]`,
                      )
                      ?.click();
                  else
                    void attachmentRequest(
                      image.messageImage ? 'previewMessageImage' : 'previewImage',
                      { path: image.path, conversationId },
                    ).catch(() => setCopyState('failed'));
                  setMenu(undefined);
                }}
              >
                <Icon name="zoom-in" />
                {t('desktop.quotes.openImagePreview')}
              </button>
            )}
          </div>
        )}
      </OverlayPresence>
      {fileError && <FeedbackToast tone="danger">{fileError}</FeedbackToast>}
      {quotable && selection && (
        <button
          type="button"
          className="quote-selection-action"
          aria-label={t('desktop.quotes.addSelection')}
          style={{ left: selection.x, top: selection.y }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => quote({ mode: 'selection', messageId: message.id, text: selection.text })}
        >
          <Icon name="reply" />
          {t('desktop.quotes.addSelection')}
        </button>
      )}
    </div>
  );
}
