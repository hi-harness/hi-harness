import type { SyncState } from '@hi-harness/client-sdk';
import { View } from 'react-native';
import { useLocale } from '../../i18n/locale';
import { useTheme } from '../../theme/theme';

export function remoteStatusKey(state?: SyncState) {
  if (!state) return 'connect.inactive';
  if (state === 'connected') return 'connect.online';
  if (state === 'disconnected') return 'connect.offline';
  return 'connect.reconnecting';
}

export function RemoteStatusDot({ state }: { state: SyncState | undefined }) {
  const {
    theme: { colors },
  } = useTheme();
  const { t } = useLocale();
  const color =
    state === 'connected'
      ? colors.success
      : state === 'connecting' || state === 'reconnecting'
        ? colors.warning
        : colors.inkMuted;
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={t(remoteStatusKey(state))}
      style={{
        width: 8,
        height: 8,
        borderRadius: 4,
        borderWidth: 1,
        borderColor: color,
        backgroundColor: state ? color : 'transparent',
      }}
    />
  );
}
