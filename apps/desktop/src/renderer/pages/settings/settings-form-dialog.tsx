import { OverlayClosingContext } from '../../ui/overlay-presence.js';
import { useContext, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from '../../ui/components.js';
import { t } from '../../i18n/locale.js';
import './settings-form-dialog.css';

export function SettingsFormDialog({
  title,
  children,
  className,
  returnFocusTo,
  leadingAction,
  headerActions,
  onClose,
  onSubmit,
  submitLabel,
  submitDisabled = false,
  busy = false,
}: {
  title: string;
  children: ReactNode;
  className?: string;
  returnFocusTo?: HTMLElement;
  headerActions?: ReactNode;
  onClose(): void;
} & (
  | {
      onSubmit(form: HTMLFormElement): void | Promise<void>;
      submitLabel: ReactNode;
      submitDisabled?: boolean;
      busy?: boolean;
      leadingAction?: ReactNode;
    }
  | {
      onSubmit?: never;
      submitLabel?: never;
      submitDisabled?: never;
      busy?: never;
      leadingAction?: never;
    }
)) {
  const closing = useContext(OverlayClosingContext);
  const Layout = onSubmit ? 'form' : 'div';
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    const trigger = returnFocusTo ?? document.activeElement;
    element.showModal();
    const first = element.querySelector<HTMLElement>(
      '.settings-form-body :is(input:not([type="hidden"]), textarea, select, [role="combobox"]):not(:disabled):not([hidden])',
    );
    const initialFocus =
      first && !first.matches('select, [role="combobox"]') ? first : element.querySelector('h2');
    initialFocus?.focus({ preventScroll: true });
    return () => {
      element.close();
      // The same commit can re-enable the button that opened this form.
      queueMicrotask(() => {
        if (
          !element.open &&
          trigger instanceof HTMLElement &&
          trigger.isConnected &&
          (!returnFocusTo || document.activeElement === document.body)
        )
          trigger.focus({ preventScroll: true });
      });
    };
  }, [returnFocusTo]);

  return createPortal(
    <dialog
      ref={dialog}
      data-overlay-closing={closing ? '' : undefined}
      inert={closing}
      className={['settings-form-dialog', className].filter(Boolean).join(' ')}
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <Layout
        className="settings-form-layout"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (
            onSubmit &&
            !busy &&
            !submitDisabled &&
            event.currentTarget instanceof HTMLFormElement
          )
            void onSubmit(event.currentTarget);
        }}
      >
        <header className="settings-form-heading">
          <h2 id={titleId} tabIndex={-1}>
            {title}
          </h2>
          {headerActions}
          <IconButton
            icon="close"
            label={t('settings.form.close')}
            onClick={onClose}
            disabled={busy}
          />
        </header>
        <div className="settings-form-body">{children}</div>
        {onSubmit && (
          <footer className="settings-form-actions">
            {leadingAction}
            <button className="pill" type="button" onClick={onClose} disabled={busy}>
              {t('desktop.action.cancel')}
            </button>
            <button className="pill primary" type="submit" disabled={busy || submitDisabled}>
              {submitLabel}
            </button>
          </footer>
        )}
      </Layout>
    </dialog>,
    document.body,
  );
}
