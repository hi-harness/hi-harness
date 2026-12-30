import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type {
  RuntimeApproval,
  RuntimeUserInputAnswers,
  RuntimeUserInputRequest,
} from '@hi-harness/contracts';
import { useLocale } from '../../i18n/locale';
import { useTheme } from '../../theme/theme';
import { AppBottomSheet, Button, MobileIcon, TextField } from '../../ui';
import { formatRuntimeApproval } from './chat-projection';

/**
 * Single canonical ApprovalCard shared by LiveChatScreen and UiWorkbenchScreen (UI-01, UI-05).
 *
 * Hierarchy matches high-fidelity Screen 030:
 * - Primary card shows the concrete command/target object first, optional rationale underneath,
 *   a Details chevron link, and two primary actions (Deny / Approve once).
 * - "Always allow for this session" is presented ONLY inside the Details bottom sheet when
 *   supported by the approval request.
 */
export function ApprovalCard({
  approval,
  submitting = false,
  onDecision,
}: {
  approval: RuntimeApproval;
  submitting?: boolean;
  onDecision(decision: 'allow' | 'deny' | 'allow-always'): void;
}) {
  const { theme, monoFamily } = useTheme();
  const { t } = useLocale();
  const [detailsOpen, setDetailsOpen] = useState(false);

  const formatted = formatRuntimeApproval(approval, t);

  return (
    <>
      <View
        style={[
          styles.card,
          {
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.borderStrong,
            borderRadius: theme.radius.lg,
            padding: theme.spacing.md,
            gap: theme.spacing.sm,
          },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={[styles.titleWrap, { gap: theme.spacing.xs }]}>
            <MobileIcon name="shield-question" size={18} color={theme.colors.warning} />
            <Text
              numberOfLines={1}
              style={[
                theme.typography.subtext,
                { fontWeight: '600', color: theme.colors.inkStrong, flexShrink: 1 },
              ]}
            >
              {formatted.title}
            </Text>
          </View>
          <Pressable
            onPress={() => setDetailsOpen(true)}
            accessibilityRole="button"
            accessibilityLabel={t('chat.approval.details')}
            style={styles.detailsBtn}
          >
            <Text style={[theme.typography.meta, { color: theme.colors.inkMuted }]}>
              {t('chat.approval.details')}
            </Text>
            <MobileIcon name="chevron-right" size={14} color={theme.colors.inkMuted} />
          </Pressable>
        </View>

        <Text
          numberOfLines={3}
          style={[
            formatted.isMonospace ? theme.typography.mono : theme.typography.subtext,
            formatted.isMonospace && {
              backgroundColor: theme.colors.surfaceSubtle,
              borderRadius: theme.radius.sm,
              paddingHorizontal: theme.spacing.sm,
              paddingVertical: theme.spacing.xs,
              fontFamily: monoFamily,
            },
            { color: theme.colors.inkStrong },
          ]}
        >
          {formatted.primaryText}
        </Text>

        {formatted.reason ? (
          <Text
            numberOfLines={2}
            style={[theme.typography.meta, { color: theme.colors.inkSecondary }]}
          >
            {formatted.reason}
          </Text>
        ) : null}

        {formatted.targetPath && formatted.targetPath !== formatted.primaryText ? (
          <Text
            numberOfLines={1}
            style={[
              theme.typography.sectionLabel,
              { color: theme.colors.inkMuted, fontFamily: monoFamily },
            ]}
          >
            {formatted.targetPath}
          </Text>
        ) : null}

        <View style={[styles.actionsRow, { gap: theme.spacing.sm, marginTop: theme.spacing.xxs }]}>
          <View style={styles.actionHalf}>
            <Button
              label={t('chat.approval.deny')}
              variant="secondary"
              disabled={submitting}
              fullWidth
              onPress={() => onDecision('deny')}
            />
          </View>
          <View style={styles.actionHalf}>
            <Button
              label={t('chat.approval.approveOnce')}
              variant="primary"
              disabled={submitting}
              fullWidth
              onPress={() => onDecision('allow')}
            />
          </View>
        </View>
      </View>

      <AppBottomSheet
        visible={detailsOpen}
        title={formatted.title}
        onClose={() => setDetailsOpen(false)}
      >
        <ScrollView style={styles.detailScroll} contentContainerStyle={styles.detailContent}>
          {formatted.command ? (
            <View style={{ gap: theme.spacing.xs }}>
              <Text
                style={[
                  theme.typography.sectionLabel,
                  { color: theme.colors.inkMuted, fontWeight: '600' },
                ]}
              >
                {t('chat.approval.command')}
              </Text>
              <Text
                selectable
                style={[
                  theme.typography.mono,
                  {
                    backgroundColor: theme.colors.surfaceSubtle,
                    color: theme.colors.inkStrong,
                    fontFamily: monoFamily,
                    padding: theme.spacing.sm,
                    borderRadius: theme.radius.sm,
                  },
                ]}
              >
                {formatted.command}
              </Text>
            </View>
          ) : null}

          {formatted.reason ? (
            <View style={{ gap: theme.spacing.xs }}>
              <Text
                style={[
                  theme.typography.sectionLabel,
                  { color: theme.colors.inkMuted, fontWeight: '600' },
                ]}
              >
                {t('chat.approval.reason')}
              </Text>
              <Text style={[theme.typography.subtext, { color: theme.colors.ink }]}>
                {formatted.reason}
              </Text>
            </View>
          ) : null}

          {formatted.files?.length ? (
            <View style={{ gap: theme.spacing.xs }}>
              <Text
                style={[
                  theme.typography.sectionLabel,
                  { color: theme.colors.inkMuted, fontWeight: '600' },
                ]}
              >
                {t('chat.approval.filesToChange')}
              </Text>
              {formatted.files.map((file, idx) => (
                <Text
                  key={idx}
                  selectable
                  style={[
                    theme.typography.mono,
                    { color: theme.colors.ink, fontFamily: monoFamily },
                  ]}
                >
                  {file}
                </Text>
              ))}
            </View>
          ) : null}

          {formatted.targetPath ? (
            <View style={{ gap: theme.spacing.xs }}>
              <Text
                style={[
                  theme.typography.sectionLabel,
                  { color: theme.colors.inkMuted, fontWeight: '600' },
                ]}
              >
                {t('chat.approval.directory')}
              </Text>
              <Text
                selectable
                style={[theme.typography.mono, { color: theme.colors.ink, fontFamily: monoFamily }]}
              >
                {formatted.targetPath}
              </Text>
            </View>
          ) : null}

          <View style={{ gap: theme.spacing.xs }}>
            <Text
              style={[
                theme.typography.sectionLabel,
                { color: theme.colors.inkMuted, fontWeight: '600' },
              ]}
            >
              {t('chat.approval.details')}
            </Text>
            <Text
              selectable
              style={[
                theme.typography.mono,
                {
                  backgroundColor: theme.colors.surfaceSubtle,
                  color: theme.colors.inkSecondary,
                  fontFamily: monoFamily,
                  padding: theme.spacing.sm,
                  borderRadius: theme.radius.sm,
                },
              ]}
            >
              {formatted.rawDetails}
            </Text>
          </View>

          <View style={[styles.actionsRow, { gap: theme.spacing.sm, marginTop: theme.spacing.xs }]}>
            <View style={styles.actionHalf}>
              <Button
                label={t('chat.approval.deny')}
                variant="secondary"
                disabled={submitting}
                fullWidth
                onPress={() => {
                  setDetailsOpen(false);
                  onDecision('deny');
                }}
              />
            </View>
            <View style={styles.actionHalf}>
              <Button
                label={t('chat.approval.approveOnce')}
                variant="primary"
                disabled={submitting}
                fullWidth
                onPress={() => {
                  setDetailsOpen(false);
                  onDecision('allow');
                }}
              />
            </View>
          </View>

          {formatted.canAllowAlways ? (
            <Button
              label={t('chat.approval.alwaysSession')}
              variant="outline"
              disabled={submitting}
              fullWidth
              onPress={() => {
                setDetailsOpen(false);
                onDecision('allow-always');
              }}
            />
          ) : null}
        </ScrollView>
      </AppBottomSheet>
    </>
  );
}

/**
 * Single canonical UserInputCard shared by LiveChatScreen and UiWorkbenchScreen (UI-01).
 */
export function UserInputCard({
  request,
  submitting = false,
  onSubmit,
}: {
  request: RuntimeUserInputRequest & { runId: string };
  submitting?: boolean;
  onSubmit(answers: RuntimeUserInputAnswers): void;
}) {
  const { theme } = useTheme();
  const { t } = useLocale();
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [freeText, setFreeText] = useState<Record<string, string>>({});

  const canSubmit = request.questions.every((q) => {
    const val = (selected[q.id] || freeText[q.id] || '').trim();
    return Boolean(val);
  });

  const handleSend = () => {
    if (!canSubmit || submitting) return;
    const answers: RuntimeUserInputAnswers = {};
    for (const q of request.questions) {
      const value = (selected[q.id] || freeText[q.id] || '').trim();
      answers[q.id] = { answers: [value] };
    }
    onSubmit(answers);
  };

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.borderStrong,
          borderRadius: theme.radius.lg,
          padding: theme.spacing.md,
          gap: theme.spacing.sm,
        },
      ]}
    >
      <View style={[styles.titleWrap, { gap: theme.spacing.xs }]}>
        <MobileIcon name="chat" size={17} color={theme.colors.calloutBar} />
        <Text
          style={[theme.typography.subtext, { fontWeight: '600', color: theme.colors.inkStrong }]}
        >
          {t('chat.userInput.title')}
        </Text>
      </View>

      {request.questions.map((q) => (
        <View key={q.id} style={{ gap: theme.spacing.xs }}>
          {q.header ? (
            <Text
              style={[
                theme.typography.sectionLabel,
                { color: theme.colors.inkMuted, fontWeight: '600' },
              ]}
            >
              {q.header}
            </Text>
          ) : null}
          <Text style={[theme.typography.subtext, { color: theme.colors.inkStrong }]}>
            {q.question}
          </Text>
          {q.options?.length ? (
            <View style={{ gap: theme.spacing.xs }}>
              {q.options.map((opt) => {
                const isPicked = selected[q.id] === opt.label;
                return (
                  <Pressable
                    key={opt.label}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: isPicked }}
                    onPress={() => {
                      setSelected((prev) => ({ ...prev, [q.id]: opt.label }));
                      setFreeText((prev) => ({ ...prev, [q.id]: '' }));
                    }}
                    style={[
                      styles.optionRow,
                      {
                        borderColor: isPicked ? theme.colors.inkStrong : theme.colors.border,
                        backgroundColor: isPicked
                          ? theme.colors.drawerActive
                          : theme.colors.surfaceSubtle,
                        borderRadius: theme.radius.sm,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        theme.typography.subtext,
                        { fontWeight: '500', color: theme.colors.inkStrong },
                      ]}
                    >
                      {opt.label}
                    </Text>
                    {opt.description ? (
                      <Text style={[theme.typography.meta, { color: theme.colors.inkMuted }]}>
                        {opt.description}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          <TextField
            value={freeText[q.id] ?? ''}
            onChangeText={(value) => {
              setFreeText((prev) => ({ ...prev, [q.id]: value }));
              if (value.trim()) {
                setSelected((prev) => {
                  const next = { ...prev };
                  delete next[q.id];
                  return next;
                });
              }
            }}
            placeholder={t('chat.userInput.submit')}
          />
        </View>
      ))}

      <Button
        label={t('chat.userInput.submit')}
        variant="primary"
        fullWidth
        disabled={!canSubmit || submitting}
        onPress={handleSend}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    marginVertical: 8,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  titleWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  detailsBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingVertical: 2,
  },
  actionsRow: {
    flexDirection: 'row',
  },
  actionHalf: {
    flex: 1,
  },
  detailScroll: {
    maxHeight: 420,
  },
  detailContent: {
    paddingBottom: 16,
    gap: 14,
  },
  optionRow: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 2,
  },
});
