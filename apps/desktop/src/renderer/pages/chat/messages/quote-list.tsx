import * as Popover from '@radix-ui/react-popover';
import type { MessageQuote } from '@hi-harness/contracts';
import { useRef, type RefObject } from 'react';
import { t } from '../../../i18n/locale.js';
import { Icon, IconButton } from '../../../ui/components.js';
import { QuoteExcerpt } from './message-markdown.js';
import type { DraftQuote } from './draft-quote.js';

type DraftList = {
  composer: RefObject<HTMLFormElement | null>;
  items: readonly DraftQuote[];
  onEdit: (item: DraftQuote) => void;
  onRemove: (item: DraftQuote) => void;
};

type SentList = {
  items: readonly MessageQuote[];
  onJump: (messageId: string) => void;
};

export function QuoteList(props: DraftList | SentList) {
  const pendingAction = useRef<(() => void) | null>(null);
  const { items } = props;
  const draft = 'composer' in props;
  if (!items.length) return null;
  const label =
    items.length === 1
      ? t('desktop.quotes.one')
      : t('desktop.quotes.count', { count: items.length });
  return (
    <Popover.Root>
      {draft ? (
        <>
          <Popover.Anchor virtualRef={props.composer} />
          <Popover.Trigger className="draft-quote-count">
            <Icon name="chat" />
            {label}
            <Icon name="chevron" />
          </Popover.Trigger>
        </>
      ) : (
        <Popover.Trigger className="sent-quote" aria-label={label}>
          <Icon name="chat" />
          <span className="sent-quote-text">
            <QuoteExcerpt quote={props.items[0]!} />
          </span>
          {items.length > 1 && <span className="sent-quote-more">+{items.length - 1}</span>}
        </Popover.Trigger>
      )}
      <Popover.Portal>
        <Popover.Content
          data-overlay-surface
          className={draft ? 'draft-quote-list' : 'draft-quote-list sent-quote-list'}
          aria-label={label}
          side="top"
          align={draft ? 'start' : 'end'}
          sideOffset={10}
          collisionPadding={12}
          onCloseAutoFocus={(event) => {
            if (!pendingAction.current) return;
            if (draft) event.preventDefault();
            pendingAction.current();
            pendingAction.current = null;
          }}
        >
          <QuoteRows list={props} onSelect={(action) => (pendingAction.current = action)} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

// Only build the full list when the popover is mounted.
function QuoteRows({
  list,
  onSelect,
}: {
  list: DraftList | SentList;
  onSelect: (action: () => void) => void;
}) {
  const draft = 'composer' in list;
  return list.items.map((item, index) => {
    const { preview, visibleText, localId } =
      'preview' in item ? item : { preview: item, visibleText: undefined, localId: index };
    const comment = preview.comment?.trim() ? preview.comment : undefined;
    const select = () => {
      onSelect(
        draft ? () => list.onEdit(list.items[index]!) : () => list.onJump(preview.messageId),
      );
    };
    return (
      <div key={localId} className="draft-quote-entry">
        <Popover.Close
          className="draft-quote-jump"
          aria-description={draft ? undefined : t('desktop.quotes.jumpToOriginal')}
          onClick={(event) => {
            const selection = window.getSelection();
            if (
              event.detail &&
              selection &&
              !selection.isCollapsed &&
              selection.containsNode(event.currentTarget, true)
            ) {
              event.preventDefault();
              return;
            }
            select();
          }}
        >
          <span className="draft-quote-label">
            {preview.mode === 'selection'
              ? t('desktop.quotes.selected')
              : t('desktop.quotes.whole')}
          </span>
          <QuoteExcerpt quote={preview} visibleText={visibleText} />
          {comment && (
            <>
              <span className="draft-quote-label">{t('desktop.quotes.comment')}</span>
              <span className="draft-quote-comment">{comment}</span>
            </>
          )}
        </Popover.Close>
        {draft && (
          <div className="draft-quote-actions">
            <Popover.Close asChild>
              <IconButton
                icon="edit"
                label={comment ? t('desktop.quotes.editComment') : t('desktop.quotes.addComment')}
                onClick={select}
              />
            </Popover.Close>
            <IconButton
              icon="trash"
              label={t('desktop.quotes.remove')}
              onClick={() => list.onRemove(list.items[index]!)}
            />
          </div>
        )}
      </div>
    );
  });
}
