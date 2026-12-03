import { OverlayPresence } from '../../ui/overlay-presence.js';
import { t } from '../../i18n/locale.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../../ui/components.js';

export function PermissionMenu({
  label,
  icon,
  danger,
  busy,
  disabled,
  onOpen,
  children,
}: {
  label: string;
  icon: IconName;
  danger: boolean;
  busy: boolean;
  disabled: boolean;
  onOpen(): void;
  children(close: () => void): ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== 'Escape') return;
        menu.current?.querySelector('button')?.focus();
      } else if (menu.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', dismiss);
    };
  }, [open]);
  return (
    <div className="permission-menu" ref={menu}>
      <button
        type="button"
        className={`permission-trigger icon-button${danger ? ' danger' : ''}${busy ? ' switching' : ''}`}
        aria-label={label}
        data-ui-tooltip={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-busy={busy}
        disabled={disabled || busy}
        onClick={() => {
          if (!open) onOpen();
          setOpen(!open);
        }}
      >
        <Icon name={icon} />
      </button>
      <OverlayPresence>
        {open && (
          <div
            data-overlay-surface
            className="permission-list"
            role="menu"
            aria-label={t('desktop.permissionMenu.select')}
          >
            {children(() => setOpen(false))}
          </div>
        )}
      </OverlayPresence>
    </div>
  );
}
