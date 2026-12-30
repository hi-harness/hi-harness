import { Image, StyleSheet, Text, View } from 'react-native';
import haiAvatarSource from '../assets/hai-avatar.png';
import { useTheme } from '../theme/theme';

export function HaiAvatar({
  size = 24,
  unclipped = false,
}: {
  size?: number;
  unclipped?: boolean;
}) {
  return (
    <Image
      source={haiAvatarSource}
      style={{
        width: size,
        height: size,
        ...(unclipped ? {} : { borderRadius: size / 2 }),
      }}
      resizeMode="contain"
    />
  );
}

export function InitialAvatar({ label, size = 34 }: { label: string; size?: number }) {
  const { theme } = useTheme();
  return (
    <View
      style={[
        styles.initial,
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: theme.colors.avatarSurface,
        },
      ]}
    >
      <Text
        style={{
          color: theme.colors.avatarText,
          fontSize: Math.round(size * 0.42),
          fontWeight: '600',
        }}
      >
        {label.slice(0, 1).toUpperCase()}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  initial: {
    alignItems: 'center',
    justifyContent: 'center',
  },
});
