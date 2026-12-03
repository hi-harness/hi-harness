import { desktopBridge, installedWindows } from '../../../host/desktop-bridge.js';
import { t } from '../../../i18n/locale.js';
import { attachmentRequest } from '../attachments.js';

/** Shared local-file actions for message bubbles and artifact cards. */
export function FileMenuItems({
  path,
  conversationId,
  onAddFile,
  onDismiss,
  onError,
}: {
  path: string;
  conversationId?: string | undefined;
  onAddFile?: ((path: string) => void) | undefined;
  onDismiss(): void;
  onError(message: string): void;
}) {
  if (!desktopBridge() && !installedWindows()) return null;
  return (
    <>
      {(
        [
          [t('desktop.files.open'), 'openLocalFile'],
          [t('desktop.files.openFolder'), 'revealLocalFile'],
        ] as const
      ).map(([label, method]) => (
        <button
          key={method}
          type="button"
          role="menuitem"
          onClick={() => {
            void attachmentRequest(method, { path, conversationId }).catch(() =>
              onError(t('desktop.files.openFailed')),
            );
            onDismiss();
          }}
        >
          {label}
        </button>
      ))}
      {onAddFile && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onAddFile(path);
            onDismiss();
          }}
        >
          {t('desktop.files.addToChat')}
        </button>
      )}
    </>
  );
}
