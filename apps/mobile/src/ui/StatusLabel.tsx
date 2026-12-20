import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '../theme/theme';
import { MobileIcon, type MobileIconName } from './Icon';

export type StatusTone = 'success' | 'neutral' | 'warning' | 'danger';

const defaultIcon: Record<StatusTone, MobileIconName> = {
  success: 'check-circle',
  neutral: 'spinner',
  warning: 'pause-circle',
  danger: 'shield-alert',
};

export function StatusLabel({
  tone,
  label,
  meta,
  icon,
}: {
  tone: StatusTone;
  label: string;
  meta?: string | undefined;
  icon?: MobileIconName | undefined;
}) {
  const { theme } = useTheme();
  const color =
    tone === 'success'
      ? theme.colors.success
      : tone === 'warning'
        ? theme.colors.warning
        : tone === 'danger'
          ? theme.colors.danger
          : theme.colors.inkMuted;

  return (
    <View style={styles.row}>
      {(icon ?? defaultIcon[tone]) === 'spinner' ? (
        <ActivityIndicator size="small" color={color} />
      ) : (
        <MobileIcon name={icon ?? defaultIcon[tone]} size={15} color={color} />
      )}
      <Text style={[theme.typography.meta, { color, fontWeight: '500' }]}>{label}</Text>
      {meta ? (
        <Text style={[theme.typography.meta, { color: theme.colors.inkMuted }]}>{meta}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
});
