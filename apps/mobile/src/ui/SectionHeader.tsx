import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '../theme/theme';
import { MobileIcon } from './Icon';

export function SectionHeader({
  label,
  collapsible = false,
  collapsed = false,
  onToggleCollapse,
  onAdd,
  addAccessibilityLabel,
}: {
  label: string;
  collapsible?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  onAdd?: () => void;
  addAccessibilityLabel?: string;
}) {
  const { theme } = useTheme();
  return (
    <View style={styles.row}>
      <Pressable
        disabled={!collapsible || !onToggleCollapse}
        onPress={onToggleCollapse}
        style={styles.labelButton}
      >
        <Text style={[theme.typography.sectionLabel, { color: theme.colors.inkMuted }]}>
          {label}
        </Text>
        {collapsible ? (
          <View style={collapsed ? styles.collapsedChevron : undefined}>
            <MobileIcon name="chevron-down" size={14} color={theme.colors.inkFaint} />
          </View>
        ) : null}
      </Pressable>
      {onAdd ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={addAccessibilityLabel ?? label}
          onPress={onAdd}
          hitSlop={8}
          style={({ pressed }) => [styles.addButton, pressed && { opacity: 0.55 }]}
        >
          <MobileIcon name="plus" size={18} color={theme.colors.inkSecondary} />
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    paddingTop: 18,
    paddingBottom: 6,
  },
  labelButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingRight: 8,
  },
  collapsedChevron: {
    transform: [{ rotate: '-90deg' }],
  },
  addButton: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
