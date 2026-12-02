import { OverlayClosingContext } from './overlay-presence.js';
import { t } from './locale.js';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';

const icons = {
  logout: 'M9 4H4v16h5M13 7l5 5-5 5m-5-5h12',
  chip: 'M6 5h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm3 4h6v6H9ZM8 2v3m4-3v3m4-3v3M8 19v3m4-3v3m4-3v3M2 8h3m-3 4h3m-3 4h3m14-8h3m-3 4h3m-3 4h3',
  chart: 'M5 20V13M12 20V4M19 20V9',
  folder: 'M3 6h6l2 2h10v12H3V6Zm0 0V4h6l2 2h10v2',
  moon: 'M20.8 13.2A8.7 8.7 0 0 1 10.8 3.1 9 9 0 1 0 20.8 13.2Z',
  reply: 'm9 4-6 6 6 6M3 10h9a8 8 0 0 1 8 8v2',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 5 5',
  edit: 'm15.5 4.5 4 4M4 20l4.5-1 12-12a2.8 2.8 0 0 0-4-4l-12 12L4 20Z',
  copy: 'M9 9h12v12H9V9ZM5 15H3V3h12v2',
  'zoom-in': 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6M7 10h6m-3-3v6',
  refresh: 'M20 7v5h-5M4 17v-5h5M5.3 8a7.5 7.5 0 0 1 12.3-2L20 9m-1.3 7a7.5 7.5 0 0 1-12.3 2L4 15',
  reset: 'M3 3v6h6M3 9a9 9 0 1 1 1 9',
  import: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  export: 'M12 15V3m-5 5 5-5 5 5M4 16v5h16v-5',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6m4-6v6',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4',
  chat: 'M20 11.5a8 8 0 0 1-8 8H7l-5 2 1.5-5A8 8 0 1 1 20 11.5Z',
  sidechats:
    'M21 9.5c0 1.4-.4 2.7-1.2 3.8L21 17l-4.1-1.3a8 8 0 0 1-3.4.8c-4.3 0-7.5-3-7.5-7s3.2-7 7.5-7 7.5 3 7.5 7ZM3.5 10a6.5 6.5 0 0 0 .7 7.6L3 21l3.8-1.2a8 8 0 0 0 7.1-.5',
  'rail-chat':
    'M21 11.5a9 8 0 0 1-9 8 10 10 0 0 1-3.5-.6L3 21l1.5-4.2A7.5 7.5 0 0 1 3 11.5a9 8 0 0 1 18 0Z',
  computer: 'M5 3h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm0 18h14',
  terminal:
    'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm3 4 3 3-3 3m6 0h4',
  ideas: 'M9 19h6m-5 3h4M8 15a6 6 0 1 1 8 0c-1 1-1 2-1 3H9c0-1 0-2-1-3Z',
  wand: 'm9 11 2-2 10 10-2 2L9 11Zm3 3 2-2M8 2v3M2 8h3m6-2 2-2M4 4l2 2m-2 7 2-2',
  'rail-ideas':
    'M8.5 16.5c0-1.4-.8-2.3-1.6-3.4a6 6 0 1 1 10.2 0c-.8 1.1-1.6 2-1.6 3.4v2a2 2 0 0 1-2 2h-3a2 2 0 0 1-2-2Zm0 .5h7m-5 3.5h3',
  memory:
    'M15.5 6a4 4 0 0 0-6-1.6 4 4 0 0 0-5 3.6 5 5 0 0 0 2 9.4h2.7c1.5 0 2.5.9 2.5 2.2V21m-5-8a3 3 0 0 0 4.5-1.5M9 8.8a3 3 0 0 1 3 2.6m6.5-4.4c.5 3 2 4.5 4 5-2 .5-3.5 2-4 5-.5-3-2-4.5-4-5 2-.5 3.5-2 4-5Z',
  goals: 'M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3Zm1 9 3 3 7-8',
  'progress-feed':
    'M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 1 1-4 0v-9a2 2 0 0 1 2-2h2M11 6h6a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1ZM10 14h8m-8 4h5',
  checklist: 'm3 6 1.5 1.5L7 5M11 6h10M3 12l1.5 1.5L7 11M11 12h10M3 18l1.5 1.5L7 17M11 18h10',
  sliders: 'M4 7h9m4 0h3M4 17h3m4 0h9M15 4.5v5M9 14.5v5',
  storage: 'M6 4h12l3 9v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6Zm-3 9h18m-13 3.5h.01m3.5 0h.01',
  apps: 'm7 2 4 4-4 4-4-4 4-4Zm10 0 4 7h-8l4-7ZM3 17a3 3 0 1 1 6 0 3 3 0 0 1-6 0Zm11-4h7v8h-7Z',
  person: 'M8 7a4 4 0 1 0 8 0 4 4 0 0 0-8 0Zm-4 14v-2a8 8 0 0 1 16 0v2',
  puzzle:
    'M9 5H3v6h2a2 2 0 1 1 0 4H3v6h6v-2a2 2 0 1 1 4 0v2h6v-6h2a2 2 0 1 0 0-4h-2V5h-6V3a2 2 0 1 0-4 0v2Z',
  paperclip:
    'M8 13.5v-7a4 4 0 0 1 8 0v11a5.5 5.5 0 0 1-11 0V8m6 5.5v-7a1 1 0 0 1 2 0v11a2.5 2.5 0 0 1-5 0V13',
  file: 'M5 2h9l5 5v15H5V2Zm9 0v6h5M8 13h8m-8 4h6',
  graph:
    'M12 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM5 22a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm14 0a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM10.7 7.7l-4.4 8.6m7-8.6 4.4 8.6',
  menu: 'M3 8h18M3 16h18',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  list: 'M3 6h18M3 12h18M3 18h18',
  pin: 'M9 3h6l-1 5 3 3v2H7v-2l3-3-1-5Zm3 10v8',
  plus: 'M12 5v14M5 12h14',
  close: 'm6 6 12 12M6 18 18 6',
  back: 'm14.5 5-7 7 7 7',
  arrow: 'M12 20V4m-6 6 6-6 6 6',
  'arrow-down': 'M12 4v16m-6-6 6 6 6-6',
  chevron: 'm7 10 5 5 5-5',
  check: 'm5 12 4 4 10-10',
  stop: 'M7 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z',
  mic: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0V5Zm-3 6v1a6 6 0 0 0 12 0v-1M12 18v4m-3 0h6',
  clock: 'M12 8v5l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
  calendar:
    'M5 4h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM7 2v5m10-5v5M3 10h18M7 14h2m3 0h2m3 0h1M7 17h2m3 0h2',
  mail: 'M3 5h18v14H3V5Zm0 0 9 8 9-8',
  link: 'm9 15 6-6m-6-3 2-2a5 5 0 0 1 7 7l-2 2m-1 5-2 2a5 5 0 0 1-7-7l2-2',
  shield: 'M12 3 4 6v6c0 4.5 3.2 7.8 8 9 4.8-1.2 8-4.5 8-9V6l-8-3Z',
  'shield-check': 'M12 3 4 6v6c0 4.5 3.2 7.8 8 9 4.8-1.2 8-4.5 8-9V6l-8-3Zm-3.5 9 2.5 2.5 4.5-5',
  'shield-alert': 'M12 3 4 6v6c0 4.5 3.2 7.8 8 9 4.8-1.2 8-4.5 8-9V6l-8-3Zm0 5.5v4.5m0 3v.01',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM2 12h20M12 2c5 5 5 15 0 20-5-5-5-15 0-20Z',
} as const;
export type IconName = keyof typeof icons;
export function Icon({ name }: { name: IconName }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={icons[name]} />
    </svg>
  );
}
export function IconButton({
  label,
  icon,
  onClick,
  disabled,
}: {
  label: string;
  icon: IconName;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="icon-button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
    >
      <Icon name={icon} />
    </button>
  );
}
export function PanelEmptyState({
  icon,
  title,
  description,
  children,
}: {
  icon: IconName;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="panel-empty-state">
      <Icon name={icon} />
      <h3>{title}</h3>
      <p>{description}</p>
      {children}
    </div>
  );
}

export function PageEmptyPrompt({
  message,
  action,
  onAction,
}: {
  message: string;
  action: string;
  onAction: (() => void) | undefined;
}) {
  return (
    <div className="page-empty-prompt">
      <span>{message}</span>
      <button type="button" className="page-empty-action" disabled={!onAction} onClick={onAction}>
        {action}
        <Icon name="chevron" />
      </button>
    </div>
  );
}

export function Status({ paused = false, children }: { paused?: boolean; children: ReactNode }) {
  return (
    <span className={`tracking ${paused ? 'paused' : ''}`}>
      <i />
      {children}
    </span>
  );
}

export const SettingsDetailContext = createContext<{
  host: HTMLDivElement | null;
  closeSettings(): void;
} | null>(null);

type DetailProps = {
  title: string;
  onClose(): void;
  children: ReactNode;
  className?: string;
  actions?: ReactNode;
};

function SettingsDetail({ title, onClose, children, className = '', actions }: DetailProps) {
  const closing = useContext(OverlayClosingContext);
  const navigation = useContext(SettingsDetailContext)!;
  const back = useRef<HTMLButtonElement>(null);
  const [trigger] = useState(() => {
    const element = document.activeElement;
    return element instanceof HTMLElement && element.closest('.settings-content') ? element : null;
  });
  const host = navigation.host;
  useLayoutEffect(() => {
    if (!host) return;
    back.current?.focus({ preventScroll: true });
    return () => {
      requestAnimationFrame(() => {
        if (!host.isConnected || document.activeElement !== document.body) return;
        if (trigger?.isConnected && trigger.offsetWidth) {
          trigger.focus({ preventScroll: true });
        } else {
          host.closest('dialog')?.querySelector<HTMLElement>('nav [aria-current]')?.focus();
        }
      });
    };
  }, [host, trigger]);
  return (
    host &&
    createPortal(
      <section
        className="settings-subpage"
        aria-label={title}
        data-overlay-closing={closing ? '' : undefined}
        inert={closing}
      >
        <header className="settings-subpage-nav">
          <button
            type="button"
            ref={back}
            className="icon-button settings-back"
            title={t('settings.detail.back')}
            aria-label={t('settings.detail.back')}
            onClick={onClose}
          >
            <Icon name="back" />
          </button>
          <h2>{title}</h2>
          <div className="settings-heading-actions">
            {actions}
            <IconButton
              label={t('settings.close')}
              icon="close"
              onClick={navigation.closeSettings}
            />
          </div>
        </header>
        <div className={'settings-subpage-body ' + className}>
          <div className="detail-panel">{children}</div>
        </div>
      </section>,
      host,
    )
  );
}

export function Drawer(props: DetailProps) {
  const settings = useContext(SettingsDetailContext);
  return settings ? <SettingsDetail {...props} /> : <WindowDrawer {...props} />;
}

function WindowDrawer({ title, onClose, children, className = '', actions }: DetailProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className={`drawer ${className}`}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialog.current) onClose();
      }}
    >
      <div className="detail-panel">
        <div className="detail-head">
          <span>{title}</span>
          <div className="detail-head-actions">
            {actions}
            <IconButton
              label={t('settings.components.closeDetails')}
              icon="close"
              onClick={onClose}
            />
          </div>
        </div>
        {children}
      </div>
    </dialog>
  );
}
