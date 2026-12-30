import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { RuntimePermission } from '@hi-harness/contracts';
import { useLocale } from '../../i18n/locale';
import { useTheme } from '../../theme/theme';
import { AppBottomSheet, ListRow, MobileIcon } from '../../ui';

/**
 * Single canonical PermissionPickerSheet shared by LiveChatScreen and UiWorkbenchScreen (UI-01).
 * Requires an explicit two-tap confirmation before enabling `full` access, and resets on close.
 */
export function PermissionPickerSheet({
  visible,
  activePermission,
  harnessLabel,
  scopeHint,
  onSelect,
  onClose,
}: {
  visible: boolean;
  activePermission: RuntimePermission;
  harnessLabel: string;
  scopeHint: string;
  onSelect(permission: RuntimePermission): void;
  onClose(): void;
}) {
  const { theme } = useTheme();
  const { t } = useLocale();
  const [confirmFullTap, setConfirmFullTap] = useState(false);

  useEffect(() => {
    if (!visible) setConfirmFullTap(false);
  }, [visible]);

  const handlePick = (permission: RuntimePermission) => {
    if (permission === 'full' && !confirmFullTap) {
      setConfirmFullTap(true);
      return;
    }
    setConfirmFullTap(false);
    onSelect(permission);
  };

  return (
    <AppBottomSheet visible={visible} title={t('chat.sheet.permission')} onClose={onClose}>
      <Text
        style={[
          theme.typography.meta,
          { color: theme.colors.inkMuted, marginBottom: theme.spacing.sm },
        ]}
      >
        {`${harnessLabel}  |  ${scopeHint}`}
      </Text>
      <ListRow
        title={t('chat.permission.ask')}
        subtitle={t('chat.permission.askDesc')}
        icon="shield"
        selected={activePermission === 'ask'}
        showDivider
        onPress={() => handlePick('ask')}
      />
      <ListRow
        title={t('chat.permission.auto')}
        subtitle={t('chat.permission.autoDesc')}
        icon="shield-check"
        selected={activePermission === 'auto'}
        showDivider
        onPress={() => handlePick('auto')}
      />
      <Pressable
        onPress={() => handlePick('full')}
        style={[
          styles.fullRow,
          confirmFullTap && {
            backgroundColor: theme.colors.dangerSoft,
            borderRadius: theme.radius.md,
            marginVertical: theme.spacing.xs,
          },
        ]}
        accessibilityRole="button"
        accessibilityState={{ selected: activePermission === 'full' }}
      >
        <MobileIcon name="shield-alert" size={20} color={theme.colors.danger} />
        <View style={styles.flex}>
          <Text
            style={[theme.typography.subtext, { fontWeight: '600', color: theme.colors.danger }]}
          >
            {confirmFullTap ? t('chat.permission.confirmFull') : t('chat.permission.full')}
          </Text>
          <Text
            style={[
              theme.typography.meta,
              { color: confirmFullTap ? theme.colors.danger : theme.colors.inkMuted },
            ]}
          >
            {confirmFullTap ? t('chat.permission.confirmFullDesc') : t('chat.permission.fullDesc')}
          </Text>
        </View>
        {activePermission === 'full' ? (
          <MobileIcon name="check" size={16} color={theme.colors.danger} />
        ) : null}
      </Pressable>
    </AppBottomSheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  fullRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 10,
    gap: 12,
  },
});
