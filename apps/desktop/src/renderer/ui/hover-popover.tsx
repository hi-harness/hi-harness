import * as Popover from '@radix-ui/react-popover';
import { useEffect, useId, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { UiTooltip } from './ui-tooltip.js';

type HoverPopoverProps = {
  open: boolean;
  onOpenChange(open: boolean): void;
  trigger: ReactElement;
  className: string;
} & (
  | { kind: 'description'; children: ReactNode }
  | { kind: 'menu'; label: string; children: (close: () => void) => ReactNode }
);

export function useRowPopover() {
  const [activeRow, setActiveRow] = useState<string>();
  return (row: string) => ({
    open: activeRow === row,
    onOpenChange(open: boolean) {
      if (open) setActiveRow(row);
      else setActiveRow((current) => (current === row ? undefined : current));
    },
  });
}

export function HoverPopover(props: HoverPopoverProps) {
  const { trigger, className, kind, open, onOpenChange } = props;
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const initialItem = useRef<'first' | 'last' | undefined>(undefined);
  const pressed = useRef(false);
  const clearTimer = () => clearTimeout(timer.current);
  function close() {
    clearTimer();
    pressed.current = false;
    initialItem.current = undefined;
    onOpenChange(false);
  }
  function peek() {
    clearTimer();
    if (!open) {
      pressed.current = false;
      initialItem.current = undefined;
      onOpenChange(true);
    }
  }
  function dismiss() {
    anchor.current?.focus({ preventScroll: true });
    close();
  }
  function leave() {
    clearTimer();
    if (!pressed.current && !panel.current?.contains(document.activeElement)) {
      timer.current = setTimeout(close, 160);
    }
  }
  function menuItems() {
    return Array.from(
      panel.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled') ?? [],
    );
  }
  function focusInitialItem() {
    if (!initialItem.current) return;
    const items = menuItems();
    (initialItem.current === 'last' ? items.at(-1) : items[0])?.focus();
    initialItem.current = undefined;
  }
  function activate(item: 'first' | 'last') {
    clearTimer();
    pressed.current = true;
    initialItem.current = item;
    onOpenChange(true);
    if (panel.current) focusInitialItem();
  }
  useEffect(() => () => clearTimeout(timer.current), []);
  const dialog = open ? anchor.current?.closest('dialog') : null;
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger
        asChild
        ref={anchor}
        aria-haspopup={kind === 'menu' ? 'menu' : undefined}
        aria-expanded={kind === 'menu' ? open : undefined}
        aria-controls={open && kind === 'menu' ? id : undefined}
        aria-describedby={open && kind === 'description' ? id : undefined}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') peek();
        }}
        onPointerLeave={leave}
        onFocus={(event) => {
          if (kind === 'description' && event.currentTarget.matches(':focus-visible')) peek();
        }}
        onBlur={(event) => {
          if (!panel.current?.contains(event.relatedTarget)) close();
        }}
        onKeyDown={(event) => {
          if (kind === 'menu' && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            activate(event.key === 'ArrowDown' ? 'first' : 'last');
          }
        }}
        onClick={(event) => {
          event.preventDefault();
          if (open && pressed.current) close();
          else if (kind === 'menu') activate('first');
          else {
            clearTimer();
            pressed.current = true;
            onOpenChange(true);
          }
        }}
      >
        {trigger}
      </Popover.Trigger>
      <Popover.Portal container={dialog}>
        <Popover.Content
          ref={panel}
          id={id}
          className={'settings-hover-popover ' + className}
          role={kind === 'menu' ? 'menu' : 'tooltip'}
          aria-label={props.kind === 'menu' ? props.label : undefined}
          sideOffset={5}
          align={kind === 'menu' ? 'end' : 'start'}
          collisionBoundary={dialog ?? null}
          collisionPadding={8}
          hideWhenDetached
          onPointerEnter={clearTimer}
          onPointerLeave={leave}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            focusInitialItem();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            if (panel.current?.contains(document.activeElement)) dismiss();
            else close();
          }}
          onKeyDown={(event) => {
            if (kind !== 'menu') return;
            if (event.key === 'Tab') {
              dismiss();
              return;
            }
            const items = menuItems();
            const current = items.indexOf(document.activeElement as HTMLButtonElement);
            let next;
            switch (event.key) {
              case 'Home':
                next = 0;
                break;
              case 'End':
                next = items.length - 1;
                break;
              case 'ArrowDown':
                next = (current + 1) % items.length;
                break;
              case 'ArrowUp':
                next = (current - 1 + items.length) % items.length;
                break;
              default:
                return;
            }
            event.preventDefault();
            items[next]?.focus();
          }}
        >
          {props.kind === 'menu' ? (
            props.children(dismiss)
          ) : (
            <UiTooltip as="div" wrap>
              {props.children}
            </UiTooltip>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
