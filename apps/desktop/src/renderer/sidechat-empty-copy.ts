import { t } from './locale.js';

export type SidechatEmptyKind = 'chats' | 'search' | 'runtime' | 'archived';

export function sidechatEmptyCopy(kind: SidechatEmptyKind) {
  const title = t(`desktop.sidechats.empty.${kind}.title`);
  return kind === 'runtime'
    ? { title }
    : { title, description: t(`desktop.sidechats.empty.${kind}.description`) };
}
