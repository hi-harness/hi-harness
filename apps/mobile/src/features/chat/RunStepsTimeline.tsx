import { useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useLocale } from '../../i18n/locale';
import { useTheme } from '../../theme/theme';
import { AppBottomSheet, ListRow, MobileIcon } from '../../ui';
import type { DerivedRunStep } from './chat-projection';

/**
 * Single canonical RunStepsTimeline & BottomSheet shared by LiveChatScreen and UiWorkbenchScreen (UI-01).
 */
export function RunStepsTimeline({
  steps,
  loading = false,
}: {
  steps: readonly DerivedRunStep[];
  loading?: boolean;
}) {
  const { theme, monoFamily } = useTheme();
  const { t } = useLocale();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  if (loading) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator size="small" color={theme.colors.inkMuted} />
      </View>
    );
  }

  if (steps.length === 0) {
    return (
      <Text style={[theme.typography.subtext, styles.empty, { color: theme.colors.inkMuted }]}>
        {t('common.empty')}
      </Text>
    );
  }

  return (
    <View style={{ gap: theme.spacing.sm }}>
      {steps.map((step) => {
        const hasDetails = Boolean(step.detail || step.output);
        const open = Boolean(expanded[step.id]);
        return (
          <Pressable
            key={step.id}
            disabled={!hasDetails}
            accessibilityRole={hasDetails ? 'button' : undefined}
            accessibilityState={hasDetails ? { expanded: open } : undefined}
            onPress={() => hasDetails && setExpanded((prev) => ({ ...prev, [step.id]: !open }))}
            style={{ gap: theme.spacing.xs }}
          >
            <View style={[styles.row, { gap: theme.spacing.sm }]}>
              <MobileIcon
                name={
                  step.status === 'failed'
                    ? 'shield-alert'
                    : step.status === 'running'
                      ? 'spinner'
                      : 'check'
                }
                size={15}
                color={
                  step.status === 'failed'
                    ? theme.colors.danger
                    : step.status === 'running'
                      ? theme.colors.calloutBar
                      : theme.colors.ink
                }
              />
              <Text
                style={[
                  theme.typography.subtext,
                  styles.title,
                  { color: theme.colors.inkStrong, fontWeight: '500' },
                ]}
              >
                {step.title}
              </Text>
              {step.time ? (
                <Text style={[theme.typography.meta, { color: theme.colors.inkMuted }]}>
                  {step.time}
                </Text>
              ) : null}
              {hasDetails ? (
                <MobileIcon
                  name={open ? 'chevron-down' : 'chevron-right'}
                  size={13}
                  color={theme.colors.inkMuted}
                />
              ) : null}
            </View>
            {open && hasDetails ? (
              <View
                style={[
                  styles.detailBox,
                  {
                    borderLeftColor: theme.colors.borderStrong,
                    backgroundColor: theme.colors.surfaceSubtle,
                    borderRadius: theme.radius.sm,
                    padding: theme.spacing.sm,
                    gap: theme.spacing.xs,
                  },
                ]}
              >
                {step.detail ? (
                  <Text
                    selectable
                    style={[
                      theme.typography.mono,
                      { color: theme.colors.inkSecondary, fontFamily: monoFamily },
                    ]}
                  >
                    {step.detail}
                  </Text>
                ) : null}
                {step.output ? (
                  <Text
                    selectable
                    style={[
                      theme.typography.mono,
                      { color: theme.colors.inkMuted, fontFamily: monoFamily },
                    ]}
                  >
                    {step.output.slice(0, 800)}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

export function RunStepsBottomSheet({
  visible,
  heading,
  steps,
  loading = false,
  children,
  onBack,
  onRetry,
  onClose,
}: {
  visible: boolean;
  heading: string;
  steps: readonly DerivedRunStep[];
  loading?: boolean;
  children?: ReactNode;
  onBack?: (() => void) | undefined;
  onRetry?: () => void;
  onClose(): void;
}) {
  const { theme } = useTheme();
  const { t } = useLocale();
  return (
    <AppBottomSheet
      visible={visible}
      title={children ? t('chat.sheet.runHistory') : t('chat.sheet.runDetails')}
      onBack={onBack}
      onClose={onClose}
    >
      {children ?? (
        <View style={styles.scrollContent}>
          <Text
            numberOfLines={2}
            style={[
              theme.typography.subtext,
              { color: theme.colors.inkStrong, fontWeight: '600', marginBottom: theme.spacing.sm },
            ]}
          >
            {heading}
          </Text>
          {!loading && !steps.length && onRetry ? (
            <ListRow
              title={t('common.loadError')}
              trailingText={t('common.retry')}
              onPress={onRetry}
            />
          ) : (
            <RunStepsTimeline steps={steps} loading={loading} />
          )}
        </View>
      )}
    </AppBottomSheet>
  );
}

const styles = StyleSheet.create({
  scrollContent: { paddingBottom: 16 },
  centered: { paddingVertical: 24, alignItems: 'center' },
  empty: { paddingVertical: 20, textAlign: 'center' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 4,
  },
  title: { flex: 1 },
  detailBox: {
    marginLeft: 22,
    borderLeftWidth: 2,
  },
});
