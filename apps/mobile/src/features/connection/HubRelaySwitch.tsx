import { useState } from 'react';
import { Alert, Switch, Text, View } from 'react-native';
import { useLocale } from '../../i18n/locale';
import { useConnection } from '../../session/connection-manager';
import type { SavedRuntimeProfile } from '../../storage/profiles';
import { useTheme } from '../../theme/theme';
import { ListRow } from '../../ui';

export function HubRelaySwitch({ profile }: { profile?: SavedRuntimeProfile }) {
  const { forceHubRelayFor, setForceHubRelay } = useConnection();
  const runtimeId = profile?.runtimeId ?? null;
  const { theme } = useTheme();
  const { t } = useLocale();
  const [busy, setBusy] = useState(false);
  const title = t('connect.forceRelay');
  const hint = t(profile ? 'connect.runtimeRelayHint' : 'connect.forceRelayHint');
  async function change(enabled: boolean) {
    setBusy(true);
    try {
      if (!(await setForceHubRelay(enabled, runtimeId))) Alert.alert(t('common.saveFailed'));
    } catch {
      Alert.alert(t('common.saveFailed'));
    } finally {
      setBusy(false);
    }
  }
  const control = (
    <Switch
      accessibilityLabel={
        profile ? [profile.hostName || profile.endpoint, title].join(', ') : title
      }
      accessibilityHint={hint}
      disabled={busy}
      value={forceHubRelayFor(runtimeId)}
      onValueChange={(enabled) => void change(enabled)}
      trackColor={{ false: theme.colors.borderStrong, true: theme.colors.inkStrong }}
      thumbColor={theme.colors.canvas}
    />
  );
  return profile ? (
    <View style={{ alignItems: 'center', gap: 4 }}>
      {control}
      <Text
        accessible={false}
        style={[theme.typography.meta, { color: theme.colors.inkSecondary }]}
      >
        {title}
      </Text>
    </View>
  ) : (
    <ListRow title={title} icon="server" subtitle={hint} trailing={control} />
  );
}
