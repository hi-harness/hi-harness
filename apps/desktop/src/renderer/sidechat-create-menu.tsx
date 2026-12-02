import { useEffect, useRef, useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { Icon } from './components.js';
import { t } from './locale.js';

export function SidechatCreateMenu({
  disabled,
  onCreateChat,
  onCreateFolder,
}: {
  disabled: boolean;
  onCreateChat(anchor: HTMLButtonElement): void;
  onCreateFolder(anchor: HTMLButtonElement): void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const folder = useRef<HTMLButtonElement>(null);
  const keyboard = useRef(false);
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const cancelClose = () => clearTimeout(closing.current);
  const close = () => {
    cancelClose();
    setOpen(false);
  };
  const leave = () => {
    cancelClose();
    if (document.activeElement === folder.current) return;
    closing.current = setTimeout(() => setOpen(false), 160);
  };
  useEffect(() => () => clearTimeout(closing.current), []);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Anchor asChild>
        <button
          ref={trigger}
          type="button"
          className="icon-button sidechat-create-trigger"
          aria-label={t('desktop.sidechats.newChat')}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={disabled}
          onPointerEnter={(event) => {
            if (event.pointerType !== 'mouse' || disabled) return;
            cancelClose();
            keyboard.current = false;
            setOpen(true);
          }}
          onPointerLeave={leave}
          onBlur={(event) => {
            if (event.relatedTarget !== folder.current) close();
          }}
          onClick={(event) => {
            close();
            onCreateChat(event.currentTarget);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            cancelClose();
            keyboard.current = true;
            setOpen(true);
            folder.current?.focus();
          }}
        >
          <Icon name="plus" />
        </button>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          className="sidechat-create-menu"
          role="menu"
          aria-label={t('settings.App.sideChats')}
          sideOffset={5}
          align="end"
          collisionPadding={8}
          hideWhenDetached
          onPointerEnter={cancelClose}
          onPointerLeave={leave}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (keyboard.current) folder.current?.focus();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            close();
            trigger.current?.focus();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Tab') {
              close();
              trigger.current?.focus();
            }
          }}
        >
          <button
            ref={folder}
            type="button"
            role="menuitem"
            onClick={() => {
              close();
              trigger.current?.focus();
              onCreateFolder(trigger.current!);
            }}
          >
            <Icon name="folder" />
            {t('desktop.sidechats.newFolder')}
          </button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
