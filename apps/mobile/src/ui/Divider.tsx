import { StyleSheet, Text, View } from 'react-native';
import { useTheme } from '../theme/theme';

export function Divider({ insetLeft = 0 }: { insetLeft?: number }) {
  const { theme } = useTheme();
  return (
    <View
      style={{
        height: theme.metrics.hairline,
        backgroundColor: theme.colors.border,
        marginLeft: insetLeft,
      }}
    />
  );
}

export function DateSeparator({ label }: { label: string }) {
  const { theme } = useTheme();
  return (
    <View style={styles.dateRow}>
      <View style={[styles.line, { backgroundColor: theme.colors.border }]} />
      <Text style={[theme.typography.meta, { color: theme.colors.inkFaint }]}>{label}</Text>
      <View style={[styles.line, { backgroundColor: theme.colors.border }]} />
    </View>
  );
}

const styles = StyleSheet.create({
  dateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    marginVertical: 14,
  },
  line: {
    width: 20,
    height: 0.5,
  },
});
