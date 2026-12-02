import { useState } from 'react';
import type { AccountView } from '@hh/contracts';
import { t } from './locale.js';

export function accountDisplayName(displayName: string) {
  const name = displayName.replace(/\[[^\s[\]@]+@[^\s[\]@]+\]\s*$/, '').trim();
  return name && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(name)
    ? name
    : t('settings.accounts.accountMenu');
}

export function AccountAvatar({ account }: { account: AccountView }) {
  const [failedSource, setFailedSource] = useState('');
  const name = accountDisplayName(account.displayName);
  const initial = [
    ...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(
      account.displayName.trim() || name,
    ),
  ][0]!.segment.toLocaleUpperCase();
  // A stable pseudo-random hue keeps the same account recognizable after restarting.
  let hash = 0;
  for (const char of account.tenantId + ':' + account.accountId)
    hash = (Math.imul(31, hash) + char.codePointAt(0)!) | 0;
  const hue = ((hash % 360) + 360) % 360;
  return (
    <span
      className="account-avatar"
      aria-hidden="true"
      style={{ backgroundColor: `hsl(${hue} 36% 89%)`, color: `hsl(${hue} 32% 30%)` }}
    >
      {account.avatarDataUrl && failedSource !== account.avatarDataUrl ? (
        <img
          src={account.avatarDataUrl}
          alt=""
          onError={() => setFailedSource(account.avatarDataUrl!)}
        />
      ) : (
        initial
      )}
    </span>
  );
}

export async function prepareAccountAvatar(file: File): Promise<string> {
  if (
    !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.type) ||
    file.size > 10 * 1024 * 1024
  )
    throw new Error(t('settings.accounts.avatarInvalid'));
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (
      !image.naturalWidth ||
      !image.naturalHeight ||
      image.naturalWidth * image.naturalHeight > 32_000_000
    )
      throw new Error(t('settings.accounts.avatarInvalid'));
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, 256, 256);
    const edge = Math.min(image.naturalWidth, image.naturalHeight);
    context.drawImage(
      image,
      (image.naturalWidth - edge) / 2,
      (image.naturalHeight - edge) / 2,
      edge,
      edge,
      0,
      0,
      256,
      256,
    );
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    if (dataUrl.length > 87_406) throw new Error(t('settings.accounts.avatarInvalid'));
    return dataUrl;
  } finally {
    URL.revokeObjectURL(url);
  }
}
