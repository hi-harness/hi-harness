import { Pressable, StyleSheet, Text, type ViewStyle } from 'react-native';
import { useTheme } from '../theme/theme';
import { MobileIcon, type MobileIconName } from './Icon';

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'destructive' | 'ghost';
export type ButtonSize = 'md' | 'pill-sm';

export function Button({
  label,
  leadingIcon,
  onPress,
  variant = 'primary',
  size = 'md',
  disabled = false,
  fullWidth = false,
  style,
}: {
  label: string;
  leadingIcon?: MobileIconName | undefined;
  onPress?: (() => void) | undefined;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  fullWidth?: boolean;
  style?: ViewStyle;
}) {
  const { theme } = useTheme();

  const backgroundColor =
    variant === 'primary'
      ? disabled
        ? theme.colors.sendDisabled
        : theme.colors.primaryButton
      : variant === 'secondary'
        ? theme.colors.secondaryButton
        : variant === 'destructive'
          ? theme.colors.dangerButton
          : variant === 'outline'
            ? theme.colors.surface
            : 'transparent';

  const textColor =
    variant === 'primary'
      ? disabled
        ? theme.colors.inkMuted
        : theme.colors.primaryButtonText
      : variant === 'destructive'
        ? theme.colors.dangerButtonText
        : theme.colors.ink;

  const borderWidth = variant === 'outline' ? 1 : 0;
  const borderColor = variant === 'outline' ? theme.colors.border : 'transparent';

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled || !onPress}
      onPress={onPress}
      style={({ pressed }) => [
        styles.base,
        size === 'pill-sm' ? styles.pillSm : styles.md,
        fullWidth && styles.fullWidth,
        { backgroundColor, borderWidth, borderColor },
        pressed && !disabled && { opacity: 0.78 },
        disabled && variant !== 'primary' && { opacity: 0.45 },
        style,
      ]}
    >
      {leadingIcon ? <MobileIcon name={leadingIcon} size={18} color={textColor} /> : null}
      <Text
        numberOfLines={1}
        style={[size === 'pill-sm' ? styles.pillText : styles.mdText, { color: textColor }]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  md: {
    minHeight: 48,
    paddingHorizontal: 18,
    borderRadius: 12,
  },
  pillSm: {
    minHeight: 34,
    paddingHorizontal: 14,
    borderRadius: 999,
  },
  fullWidth: {
    width: '100%',
  },
  mdText: {
    fontSize: 15,
    fontWeight: '600',
  },
  pillText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
