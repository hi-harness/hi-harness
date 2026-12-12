import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '../theme/theme';

export interface UnderlineTabOption<T extends string> {
  readonly id: T;
  readonly label: string;
}

export function UnderlineTabs<T extends string>({
  tabs,
  value,
  onChange,
}: {
  tabs: readonly UnderlineTabOption<T>[];
  value: T;
  onChange(next: T): void;
}) {
  const { theme } = useTheme();
  return (
    <View
      style={[
        styles.bar,
        {
          borderBottomColor: theme.colors.border,
          paddingHorizontal: theme.spacing.lg,
          gap: theme.spacing.xl,
        },
      ]}
      accessibilityRole="tablist"
    >
      {tabs.map((item) => {
        const active = value === item.id;
        return (
          <Pressable
            key={item.id}
            onPress={() => onChange(item.id)}
            style={styles.tab}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
          >
            <Text
              numberOfLines={1}
              style={[
                theme.typography.subtext,
                {
                  color: active ? theme.colors.inkStrong : theme.colors.inkMuted,
                  fontWeight: active ? '600' : '500',
                },
              ]}
            >
              {item.label}
            </Text>
            {active ? (
              <View style={[styles.underline, { backgroundColor: theme.colors.inkStrong }]} />
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tab: {
    paddingVertical: 11,
    position: 'relative',
    alignItems: 'center',
  },
  underline: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    height: 2,
    borderRadius: 1,
  },
});
