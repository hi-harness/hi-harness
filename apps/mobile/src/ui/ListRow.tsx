import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '../theme/theme';
import { MobileIcon, type MobileIconName } from './Icon';

export function ListRow({
  title,
  subtitle,
  icon,
  leading,
  trailingText,
  trailing,
  showChevron = false,
  selected = false,
  active = false,
  destructive = false,
  showDivider = false,
  compact = false,
  onPress,
}: {
  title: string;
  subtitle?: string | undefined;
  icon?: MobileIconName | undefined;
  leading?: ReactNode;
  trailingText?: string | undefined;
  trailing?: ReactNode;
  showChevron?: boolean;
  selected?: boolean;
  active?: boolean;
  destructive?: boolean;
  showDivider?: boolean;
  compact?: boolean;
  onPress?: (() => void) | undefined;
}) {
  const { theme } = useTheme();
  const titleColor = destructive ? theme.colors.danger : theme.colors.ink;
  const iconColor = destructive ? theme.colors.danger : theme.colors.inkSecondary;

  return (
    <View>
      <Pressable
        accessibilityRole={onPress ? 'button' : undefined}
        disabled={!onPress}
        onPress={onPress}
        style={({ pressed }) => [
          styles.row,
          {
            minHeight: compact ? 42 : theme.metrics.rowMinHeight,
            paddingVertical: compact ? 8 : 12,
            paddingHorizontal: active ? 12 : 4,
            borderRadius: active ? theme.radius.md : 0,
            backgroundColor: active ? theme.colors.drawerActive : 'transparent',
          },
          pressed && onPress && { opacity: 0.65 },
        ]}
      >
        {(leading || icon) && (
          <View style={styles.leading}>
            {leading ?? (icon ? <MobileIcon name={icon} size={18} color={iconColor} /> : null)}
          </View>
        )}
        <View style={styles.copy}>
          <Text
            numberOfLines={1}
            style={[
              active ? theme.typography.bodyStrong : theme.typography.body,
              { color: titleColor },
            ]}
          >
            {title}
          </Text>
          {subtitle ? (
            <Text
              numberOfLines={2}
              style={[theme.typography.meta, styles.subtitle, { color: theme.colors.inkMuted }]}
            >
              {subtitle}
            </Text>
          ) : null}
        </View>
        <View style={styles.trailing}>
          {trailingText ? (
            <Text style={[theme.typography.subtext, { color: theme.colors.inkMuted }]}>
              {trailingText}
            </Text>
          ) : null}
          {selected ? (
            <MobileIcon name="check" size={16} color={theme.colors.inkSecondary} />
          ) : null}
          {showChevron ? (
            <MobileIcon name="chevron-right" size={16} color={theme.colors.inkFaint} />
          ) : null}
          {trailing}
        </View>
      </Pressable>
      {showDivider ? (
        <View
          style={{
            height: theme.metrics.hairline,
            backgroundColor: theme.colors.border,
          }}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  leading: {
    width: 28,
    alignItems: 'flex-start',
    justifyContent: 'center',
    marginRight: 6,
  },
  copy: {
    flex: 1,
    justifyContent: 'center',
  },
  subtitle: {
    marginTop: 2,
  },
  trailing: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginLeft: 10,
  },
});
