import { Icon } from '../../ui/components.js';
import { t } from '../../i18n/locale.js';

export function SidechatCreateMenu({
  disabled,
  onCreateChat,
}: {
  disabled: boolean;
  folderDisabled?: boolean;
  onCreateChat(anchor: HTMLButtonElement): void;
  onCreateFolder?(anchor: HTMLButtonElement): void;
}) {
  return (
    <button
      type="button"
      className="sidechat-create-trigger"
      disabled={disabled}
      onClick={(event) => onCreateChat(event.currentTarget)}
    >
      <Icon name="plus" />
      {t('desktop.sidechats.newChat')}
    </button>
  );
}
