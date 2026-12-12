import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { MessageReference, RuntimePermission } from '@hi-harness/contracts';
import { useLocale } from '../../i18n/locale';
import { useTheme } from '../../theme/theme';
import { IconButton, MobileIcon } from '../../ui';
import { resolveComposerAction } from './composer-action';

export interface PendingAttachmentChip {
  readonly attachmentId: string;
  readonly name: string;
  readonly kind: 'image' | 'file';
}

export interface ActiveQuoteDraft {
  readonly previewText: string;
}

/**
 * Single canonical Composer shared by LiveChatScreen and UiWorkbenchScreen (UI-01, UI-02).
 * All primary action visuals, accessibility labels, disabled states, and click dispatch are
 * derived from `resolveComposerAction()` so the displayed control can never diverge from behavior.
 */
export function Composer({
  value,
  assistantName,
  onChangeText,
  isRunning = false,
  isOffline = false,
  uploadingAttachment = false,
  submitting = false,
  activeQuote = null,
  onClearQuote,
  pendingAttachments = [],
  onRemovePendingAttachment,
  references = [],
  onRemoveReference,
  modelLabel,
  permission,
  onOpenAdd,
  onOpenModel,
  onOpenPermission,
  onSend,
  onSteer,
  onStop,
}: {
  value: string;
  assistantName: string;
  onChangeText(text: string): void;
  isRunning?: boolean;
  isOffline?: boolean;
  uploadingAttachment?: boolean;
  submitting?: boolean;
  activeQuote?: ActiveQuoteDraft | null;
  onClearQuote?: (() => void) | undefined;
  pendingAttachments?: readonly PendingAttachmentChip[];
  onRemovePendingAttachment?: ((attachmentId: string) => void) | undefined;
  references?: readonly MessageReference[];
  onRemoveReference?: ((index: number) => void) | undefined;
  modelLabel: string;
  permission: RuntimePermission;
  onOpenAdd(): void;
  onOpenModel(): void;
  onOpenPermission(): void;
  onSend(): void;
  onSteer(): void;
  onStop(): void;
}) {
  const { theme } = useTheme();
  const { t } = useLocale();

  const action = resolveComposerAction({
    text: value,
    isRunning,
    hasAttachments: pendingAttachments.length > 0,
    hasReferences: references.length > 0,
    hasQuote: Boolean(activeQuote),
    uploading: uploadingAttachment,
    offline: isOffline,
    submitting,
  });

  const handlePrimaryPress = () => {
    if (action.disabled) return;
    if (action.kind === 'stop') onStop();
    else if (action.kind === 'steer') onSteer();
    else if (action.kind === 'send') onSend();
  };

  const permissionLabel =
    permission === 'ask'
      ? t('chat.permission.ask')
      : permission === 'full'
        ? t('chat.permission.full')
        : t('chat.permission.auto');

  const permissionIcon =
    permission === 'full' ? 'shield-alert' : permission === 'ask' ? 'shield' : 'shield-check';

  return (
    <View
      style={[
        styles.outer,
        {
          backgroundColor: theme.colors.canvas,
          paddingHorizontal: theme.spacing.md,
          paddingTop: theme.spacing.xs,
          paddingBottom: theme.spacing.sm,
        },
      ]}
    >
      {activeQuote ? (
        <View
          style={[
            styles.quoteBar,
            {
              backgroundColor: theme.colors.surfaceSubtle,
              borderColor: theme.colors.border,
              borderRadius: theme.radius.md,
              marginBottom: theme.spacing.xs,
            },
          ]}
        >
          <View style={styles.flex}>
            <Text style={[theme.typography.sectionLabel, { color: theme.colors.inkMuted }]}>
              {t('chat.quoting')}
            </Text>
            <Text
              numberOfLines={1}
              style={[theme.typography.meta, { color: theme.colors.inkSecondary }]}
            >
              {activeQuote.previewText}
            </Text>
          </View>
          {onClearQuote ? (
            <IconButton
              icon="close"
              size={15}
              accessibilityLabel={t('common.close')}
              onPress={onClearQuote}
            />
          ) : null}
        </View>
      ) : null}

      {references.length > 0 || pendingAttachments.length > 0 || uploadingAttachment ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={[styles.chipsScroll, { gap: theme.spacing.xs }]}
        >
          {uploadingAttachment ? (
            <View
              style={[
                styles.chip,
                {
                  backgroundColor: theme.colors.surfaceSubtle,
                  borderColor: theme.colors.border,
                  borderRadius: theme.radius.pill,
                },
              ]}
            >
              <ActivityIndicator size="small" color={theme.colors.inkMuted} />
              <Text style={[theme.typography.meta, { color: theme.colors.inkMuted }]}>
                {t('chat.uploading')}
              </Text>
            </View>
          ) : null}
          {pendingAttachments.map((att) => (
            <View
              key={att.attachmentId}
              style={[
                styles.chip,
                {
                  backgroundColor: theme.colors.surfaceSubtle,
                  borderColor: theme.colors.border,
                  borderRadius: theme.radius.pill,
                },
              ]}
            >
              <MobileIcon
                name={att.kind === 'image' ? 'photo' : 'file'}
                size={13}
                color={theme.colors.inkSecondary}
              />
              <Text
                numberOfLines={1}
                style={[styles.chipText, theme.typography.meta, { color: theme.colors.ink }]}
              >
                {att.name}
              </Text>
              {onRemovePendingAttachment ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('common.close')}
                  hitSlop={6}
                  onPress={() => onRemovePendingAttachment(att.attachmentId)}
                >
                  <MobileIcon name="close" size={12} color={theme.colors.inkMuted} />
                </Pressable>
              ) : null}
            </View>
          ))}
          {references.map((ref, idx) => (
            <View
              key={`${ref.sourceId}-${ref.id}-${idx}`}
              style={[
                styles.chip,
                {
                  backgroundColor: theme.colors.surfaceSubtle,
                  borderColor: theme.colors.border,
                  borderRadius: theme.radius.pill,
                },
              ]}
            >
              <MobileIcon name="reference-chat" size={13} color={theme.colors.inkSecondary} />
              <Text
                numberOfLines={1}
                style={[styles.chipText, theme.typography.meta, { color: theme.colors.ink }]}
              >
                {ref.title}
              </Text>
              {onRemoveReference ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('common.close')}
                  hitSlop={6}
                  onPress={() => onRemoveReference(idx)}
                >
                  <MobileIcon name="close" size={12} color={theme.colors.inkMuted} />
                </Pressable>
              ) : null}
            </View>
          ))}
        </ScrollView>
      ) : null}

      {action.blockedReasonKey ? (
        <Text
          style={[
            theme.typography.meta,
            {
              color: theme.colors.warning,
              marginBottom: theme.spacing.xs,
              paddingHorizontal: theme.spacing.xs,
            },
          ]}
        >
          {t(action.blockedReasonKey)}
        </Text>
      ) : null}

      <View
        style={[
          styles.card,
          {
            backgroundColor: theme.colors.composer,
            borderColor: theme.colors.border,
            borderRadius: theme.radius.xl,
          },
        ]}
      >
        <View style={styles.topRow}>
          <IconButton
            icon="plus"
            size={20}
            color={theme.colors.ink}
            accessibilityLabel={t('chat.sheet.addToMessage')}
            disabled={isOffline}
            onPress={onOpenAdd}
          />
          <TextInput
            value={value}
            onChangeText={onChangeText}
            placeholder={
              isRunning
                ? t('chat.steerPlaceholder')
                : t('chat.messagePlaceholder', { assistant: assistantName })
            }
            placeholderTextColor={theme.colors.inkFaint}
            multiline
            editable={!submitting}
            style={[styles.input, theme.typography.body, { color: theme.colors.inkStrong }]}
          />
          <Pressable
            disabled={action.disabled}
            onPress={handlePrimaryPress}
            accessibilityRole="button"
            accessibilityLabel={t(action.labelKey)}
            accessibilityState={{ disabled: action.disabled, busy: submitting }}
            style={({ pressed }) => [
              styles.sendBtn,
              {
                backgroundColor: action.disabled
                  ? theme.colors.sendDisabled
                  : theme.colors.primaryButton,
                borderRadius: theme.radius.pill,
              },
              pressed && !action.disabled && { opacity: 0.85 },
            ]}
          >
            {submitting ? (
              <ActivityIndicator size="small" color={theme.colors.inkMuted} />
            ) : (
              <MobileIcon
                name={action.icon}
                size={17}
                color={action.disabled ? theme.colors.inkMuted : theme.colors.primaryButtonText}
              />
            )}
          </Pressable>
        </View>

        <View style={[styles.metaRow, { gap: theme.spacing.md }]}>
          <Pressable
            onPress={onOpenModel}
            style={styles.metaChip}
            accessibilityRole="button"
            accessibilityLabel={t('chat.sheet.selectModel')}
          >
            <Text
              numberOfLines={1}
              style={[theme.typography.meta, styles.metaText, { color: theme.colors.inkSecondary }]}
            >
              {modelLabel}
            </Text>
            <MobileIcon name="chevron-down" size={12} color={theme.colors.inkMuted} />
          </Pressable>
          <Pressable
            onPress={onOpenPermission}
            style={styles.metaChip}
            accessibilityRole="button"
            accessibilityLabel={t('chat.sheet.permission')}
          >
            <MobileIcon
              name={permissionIcon}
              size={14}
              color={permission === 'full' ? theme.colors.danger : theme.colors.inkSecondary}
            />
            <Text
              numberOfLines={1}
              style={[
                theme.typography.meta,
                styles.metaText,
                { color: permission === 'full' ? theme.colors.danger : theme.colors.inkSecondary },
              ]}
            >
              {permissionLabel}
            </Text>
            <MobileIcon name="chevron-down" size={12} color={theme.colors.inkMuted} />
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  outer: {},
  flex: { flex: 1 },
  quoteBar: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    paddingLeft: 12,
    paddingRight: 4,
    paddingVertical: 6,
    gap: 8,
  },
  chipsScroll: {
    paddingBottom: 8,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 5,
    gap: 6,
    maxWidth: 210,
  },
  chipText: {
    flexShrink: 1,
  },
  card: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingTop: 6,
    paddingBottom: 8,
    gap: 6,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 6,
  },
  input: {
    flex: 1,
    maxHeight: 120,
    paddingTop: 8,
    paddingBottom: 8,
    paddingHorizontal: 4,
  },
  sendBtn: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 2,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  metaChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    maxWidth: '48%',
  },
  metaText: {
    flexShrink: 1,
  },
});
