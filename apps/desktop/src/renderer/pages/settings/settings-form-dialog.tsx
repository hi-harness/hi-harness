import { OverlayClosingContext } from '../../ui/overlay-presence.js';
import { createContext, useContext, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from '../../ui/components.js';
import { t } from '../../i18n/locale.js';
import './settings-form-dialog.css';

type DialogOptions = { className?: string | undefined; returnFocusTo?: HTMLElement | undefined };
type FormProps = {
  title: string;
  description?: string | undefined;
  children: ReactNode;
  headerActions?: ReactNode;
  onClose(): void;
} & (
  | {
      onSubmit(form: HTMLFormElement): void | Promise<void>;
      submitLabel: ReactNode;
      cancelLabel?: ReactNode;
      submitDisabled?: boolean;
      busy?: boolean;
      leadingAction?: ReactNode;
      footerActions?: never;
    }
  | {
      onSubmit?: never;
      submitLabel?: never;
      cancelLabel?: never;
      submitDisabled?: never;
      busy?: never;
      leadingAction?: never;
      footerActions?: ReactNode;
    }
);

const FormHost = createContext<{
  titleId: string;
  descriptionId: string;
  close: { current: (() => void) | undefined };
} | null>(null);

function focusForm(element: HTMLDialogElement) {
  const first = element.querySelector<HTMLElement>(
    '.settings-form-body :is(input:not([type="hidden"]), textarea, select, [role="combobox"]):not(:disabled):not([hidden])',
  );
  const initialFocus =
    first && !first.matches('select, [role="combobox"]') ? first : element.querySelector('h2');
  initialFocus?.focus({ preventScroll: true });
}

export function SettingsFormDialog(props: FormProps & DialogOptions) {
  return (
    <SettingsFormHost className={props.className} returnFocusTo={props.returnFocusTo}>
      <SettingsFormView {...props} />
    </SettingsFormHost>
  );
}

/** Keeps the native dialog open while its active SettingsFormView changes. */
export function SettingsFormHost({
  children,
  className,
  returnFocusTo,
}: {
  children: ReactNode;
} & DialogOptions) {
  const close = useRef<(() => void) | undefined>(undefined);
  const closing = useContext(OverlayClosingContext);
  const dialog = useRef<HTMLDialogElement>(null);
  const pressedBackdrop = useRef(false);
  const titleId = useId();
  const descriptionId = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    const previousFocus = document.activeElement;
    const trigger = returnFocusTo ?? previousFocus;
    element.showModal();
    focusForm(element);
    return () => {
      element.close();
      // The same commit can re-enable the button that opened this form.
      queueMicrotask(() => {
        if (
          !element.open &&
          trigger instanceof HTMLElement &&
          trigger.isConnected &&
          (!returnFocusTo ||
            document.activeElement === document.body ||
            document.activeElement === previousFocus)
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
        close.current?.();
      }}
      onPointerDownCapture={(event) => {
        // Switching tabs can resize the dialog between pointer down and click.
        pressedBackdrop.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (pressedBackdrop.current && event.target === event.currentTarget) close.current?.();
      }}
    >
      <FormHost.Provider value={{ titleId, descriptionId, close }}>{children}</FormHost.Provider>
    </dialog>,
    document.body,
  );
}

export function SettingsFormView({
  title,
  description,
  children,
  leadingAction,
  headerActions,
  footerActions,
  onClose,
  onSubmit,
  cancelLabel,
  submitLabel,
  submitDisabled = false,
  busy = false,
}: FormProps) {
  const { titleId, descriptionId, close } = useContext(FormHost)!;
  const Layout = onSubmit ? 'form' : 'div';
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    close.current = busy ? undefined : onClose;
    return () => {
      close.current = undefined;
    };
  }, [close, busy, onClose]);
  useLayoutEffect(() => {
    const dialog = heading.current?.closest('dialog');
    if (description) dialog?.setAttribute('aria-describedby', descriptionId);
    else dialog?.removeAttribute('aria-describedby');
  }, [description, descriptionId]);
  useLayoutEffect(() => {
    const dialog = heading.current?.closest('dialog');
    if (dialog?.open) focusForm(dialog);
  }, []);
  return (
    <Layout
      className="settings-form-layout"
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (onSubmit && !busy && !submitDisabled && event.currentTarget instanceof HTMLFormElement)
          void onSubmit(event.currentTarget);
      }}
    >
      <header className="settings-form-heading">
        <h2 ref={heading} id={titleId} tabIndex={-1}>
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
      <div className="settings-form-body">
        {description && (
          <p className="settings-form-description" id={descriptionId}>
            {description}
          </p>
        )}
        {children}
      </div>
      {onSubmit ? (
        <footer className="settings-form-actions">
          {leadingAction}
          <button className="pill" type="button" onClick={onClose} disabled={busy}>
            {cancelLabel ?? t('desktop.action.cancel')}
          </button>
          <button className="pill primary" type="submit" disabled={busy || submitDisabled}>
            {submitLabel}
          </button>
        </footer>
      ) : (
        footerActions && <footer className="settings-form-actions">{footerActions}</footer>
      )}
    </Layout>
  );
}
