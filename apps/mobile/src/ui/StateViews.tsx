import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useLocale } from '../i18n/locale';
import { useTheme } from '../theme/theme';
import { Button } from './Button';
import { MobileIcon, type MobileIconName } from './Icon';

export function LoadingState({ label }: { label?: string | undefined }) {
  const { theme } = useTheme();
  return (
    <View style={styles.centered} accessibilityRole="progressbar">
      <ActivityIndicator color={theme.colors.calloutBar} />
      {label ? (
        <Text
          style={[
            theme.typography.meta,
            { color: theme.colors.inkMuted, marginTop: theme.spacing.sm },
          ]}
        >
          {label}
        </Text>
      ) : null}
    </View>
  );
}

export function EmptyState({
  icon,
  title,
  subtitle,
  actionLabel,
  onAction,
  refreshing = false,
  onRefresh,
}: {
  icon?: MobileIconName | undefined;
  title: string;
  subtitle?: string | undefined;
  actionLabel?: string | undefined;
  onAction?: (() => void) | undefined;
  refreshing?: boolean | undefined;
  onRefresh?: (() => void) | undefined;
}) {
  const { theme } = useTheme();
  const body = (
    <View style={[styles.centeredPad, { gap: theme.spacing.sm }]}>
      {icon ? <MobileIcon name={icon} size={28} color={theme.colors.inkFaint} /> : null}
      <Text style={[theme.typography.body, styles.centerText, { color: theme.colors.inkMuted }]}>
        {title}
      </Text>
      {subtitle ? (
        <Text style={[theme.typography.meta, styles.centerText, { color: theme.colors.inkFaint }]}>
          {subtitle}
        </Text>
      ) : null}
      {actionLabel && onAction ? (
        <View style={{ marginTop: theme.spacing.xs }}>
          <Button label={actionLabel} variant="outline" size="pill-sm" onPress={onAction} />
        </View>
      ) : null}
    </View>
  );

  if (onRefresh) {
    return (
      <ScrollView
        contentContainerStyle={styles.scrollCenter}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        {body}
      </ScrollView>
    );
  }
  return body;
}

export function ErrorState({
  title,
  message,
  onRetry,
  refreshing = false,
  onRefresh,
}: {
  title?: string | undefined;
  message?: string | undefined;
  onRetry?: (() => void) | undefined;
  refreshing?: boolean | undefined;
  onRefresh?: (() => void) | undefined;
}) {
  const { theme } = useTheme();
  const { t } = useLocale();
  const body = (
    <View style={[styles.centeredPad, { gap: theme.spacing.sm }]}>
      <MobileIcon name="wifi-off" size={28} color={theme.colors.danger} />
      <Text style={[theme.typography.body, styles.centerText, { color: theme.colors.inkStrong }]}>
        {title ?? t('common.loadError')}
      </Text>
      {message ? (
        <Text style={[theme.typography.meta, styles.centerText, { color: theme.colors.inkMuted }]}>
          {message}
        </Text>
      ) : null}
      {onRetry ? (
        <View style={{ marginTop: theme.spacing.xs }}>
          <Button label={t('common.retry')} variant="primary" size="pill-sm" onPress={onRetry} />
        </View>
      ) : null}
    </View>
  );

  if (onRefresh) {
    return (
      <ScrollView
        contentContainerStyle={styles.scrollCenter}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        {body}
      </ScrollView>
    );
  }
  return body;
}

const styles = StyleSheet.create({
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 32,
  },
  centeredPad: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    paddingVertical: 36,
  },
  scrollCenter: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  centerText: {
    textAlign: 'center',
  },
});
