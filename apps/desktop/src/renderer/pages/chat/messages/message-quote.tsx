import type { ChatFileSource } from '../../../host/native-channels.js';
import { attachmentIdFromPath } from '@hi-harness/contracts/chat-attachment';
import { SpeechOutput } from '../speech-output.js';
import { FeedbackToast } from '../../../ui/result-toast.js';
import { OverlayPresence } from '../../../ui/overlay-presence.js';
import { desktopBridge, installedWindows, windowsHost } from '../../../host/desktop-bridge.js';
import { desktopLanguage, t } from '../../../i18n/locale.js';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ChatMessage } from '@hi-harness/contracts';
import { Icon } from '../../../ui/components.js';
import { desktopIdentity } from '../../../host/account-client.js';
import { attachmentRequest } from '../attachments.js';
import { imageActions } from '../chat-image.js';
import { messageClipboardText } from './message-references.js';
import { messageTime } from './message-time.js';
import { EventReference } from '../event-reference.js';
import { UiTooltip } from '../../../ui/ui-tooltip.js';
import { createDraftQuote, type DraftQuote, type QuoteSelection } from './draft-quote.js';
import { QuoteAnchors, type QuoteControls } from './quote-anchors.js';
import './message-quote.css';

export function QuotableMessage({
  message,
  conversationId,
  enabled,
  onQuote,
  quoteControls,
  onAddFile,
  footer,
  extraAction,
  children,
}: {
  message: ChatMessage;
  conversationId?: string | undefined;
  enabled: boolean;
  onQuote: (item: DraftQuote) => void;
  quoteControls?: QuoteControls | undefined;
  onAddFile?: ((path: string, source: ChatFileSource) => void) | undefined;
  footer?: ReactNode;
  extraAction?: ReactNode;
  children: ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    keyboard: boolean;
    image?: ReturnType<typeof imageActions>;
    file?: string | undefined;
    source?: ChatFileSource | undefined;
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
  const [selection, setSelection] = useState<QuoteSelection & { x: number; y: number }>();
  const finishSelection = useCallback(
    function finishSelection() {
      document.removeEventListener('mouseup', finishSelection);
      const current = window.getSelection();
      if (
        !enabled ||
        !current?.rangeCount ||
        current.isCollapsed ||
        !body.current?.contains(current.anchorNode) ||
        !body.current.contains(current.focusNode)
      ) {
        setSelection(undefined);
        return;
      }
      const text = current.toString();
      if (!text.trim()) {
        setSelection(undefined);
        return;
      }
      const range = current.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      const prefix = document.createRange();
      prefix.selectNodeContents(body.current);
      prefix.setEnd(range.startContainer, range.startOffset);
      const start = prefix.toString().length;
      setSelection({
        offsets: { start, end: start + range.toString().length },
        text,
        x: Math.min(Math.max(8, rect.left + (rect.width - 24) / 2), window.innerWidth - 32),
        y: Math.max(8, rect.top - 32),
      });
    },
    [enabled],
  );
  useEffect(
    () => () => document.removeEventListener('mouseup', finishSelection),
    [finishSelection],
  );
  useEffect(() => {
    if (!selection) return;
    const dismiss = () => setSelection(undefined);
    const changed = () => {
      if (window.getSelection()?.isCollapsed) dismiss();
    };
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    document.addEventListener('selectionchange', changed);
    return () => {
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
      document.removeEventListener('selectionchange', changed);
    };
  }, [selection]);
  function quote(selected?: QuoteSelection) {
    setMenu(undefined);
    setSelection(undefined);
    const current = window.getSelection();
    // Use the same browser text projection for a whole reply and a selection within it.
    let visibleText: string | undefined;
    if (
      current &&
      body.current &&
      (current.isCollapsed || body.current.contains(current.anchorNode))
    ) {
      if (!selected && message.role === 'assistant') {
        current.selectAllChildren(body.current);
        visibleText = current.toString() || undefined;
      }
      current.removeAllRanges();
    }
    onQuote(createDraftQuote(message, selected, visibleText));
  }
  function openContextMenu(target: Element, x: number, y: number, keyboard: boolean) {
    const image = imageActions(target);
    const reference = target.closest<HTMLElement>('[data-file-path]')?.dataset;
    const file = reference?.filePath;
    const attachmentId =
      message.role === 'user'
        ? (reference?.attachmentId ?? (image?.path && attachmentIdFromPath(image.path)))
        : undefined;
    menuOrigin.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFileError('');
    setMenu({
      x: Math.min(x, window.innerWidth - 180),
      y: Math.max(8, Math.min(y, window.innerHeight - (file ? 240 : image ? 190 : 150))),
      keyboard,
      image,
      file,
      source: attachmentId
        ? { attachmentId }
        : conversationId && message.role === 'assistant'
          ? { conversationId, messageId: message.id }
          : undefined,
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
          // A drag ending in the bubble padding still selects the last character.
          if (enabled && event.button === 0) {
            document.addEventListener('mouseup', finishSelection, { once: true });
          }
        }}
        onMouseUp={finishSelection}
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
          <button
            type="button"
            className="quote-icon-button"
            aria-label={quoteLabel}
            onClick={() => quote()}
          >
            <Icon name="reply" />
            <UiTooltip className="hh-inline-tooltip" aria-hidden="true">
              {quoteLabel}
            </UiTooltip>
          </button>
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
      {quoteControls && <QuoteAnchors body={body} controls={quoteControls} />}
      <OverlayPresence>
        {menu && (
          <div
            data-overlay-surface
            ref={contextMenu}
            className="message-context-menu"
            role="menu"
            style={{ left: menu.x, top: menu.y }}
          >
            {menu.file && menu.source && (desktopBridge() || installedWindows()) && (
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
                      void attachmentRequest(method, {
                        path: menu.file,
                        ...menu.source,
                      }).catch(() => setFileError(t('desktop.quotes.openFailed')));
                      setMenu(undefined);
                    }}
                  >
                    <Icon name={icon} />
                    {label}
                  </button>
                ))}
              </>
            )}
            {(menu.file || menu.image?.path) &&
              menu.source &&
              onAddFile &&
              (desktopBridge() || windowsHost()) && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onAddFile((menu.file || menu.image?.path)!, menu.source!);
                    setMenu(undefined);
                  }}
                >
                  <Icon name="paperclip" />
                  {t('desktop.quotes.addToChat')}
                </button>
              )}
            <button type="button" role="menuitem" onClick={() => quote()}>
              <Icon name="reply" />
              {quoteLabel}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                if (menu.image)
                  void menu.image.copy().then(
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
                  menu.image?.preview();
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
      {enabled && selection && (
        <button
          type="button"
          className="quote-selection-action quote-icon-button"
          aria-label={t('desktop.quotes.quoteSelection')}
          data-ui-tooltip={t('desktop.quotes.quoteSelection')}
          style={{ left: selection.x, top: selection.y }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => quote(selection)}
        >
          <Icon name="reply" />
        </button>
      )}
    </div>
  );
}
