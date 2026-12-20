import { Fragment, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { readChatInlineImage, splitChatInlineImages } from '@hi-harness/client-sdk';
import { useLocale } from '../../i18n/locale';
import { useConnection, type ActiveSessionContext } from '../../session/connection-manager';
import { useTheme } from '../../theme/theme';
import { AppBar, IconButton, Screen } from '../../ui';
import { MarkdownView } from '../../ui/MarkdownView';
import { cacheImage, cachedImage } from './image-preview-cache';
import type { ChatImageScope } from './image-viewport';

export function ChatMarkdown({
  content,
  source,
}: {
  content: string;
  source?: (ChatImageScope & { messageId: string }) | undefined;
}) {
  const { t } = useLocale();
  return (
    <MarkdownView
      content={content}
      renderImages={(text, renderText) => {
        const parts = splitChatInlineImages(text, source);
        return parts.map((part, index) => {
          // Adjacent native views already start on a new line.
          if (part.kind === 'text') {
            const value = part.text.replace(/^\n|\n$/g, '');
            return value ? <Fragment key={index}>{renderText(value)}</Fragment> : null;
          }
          const label = part.alt || t('chat.image');
          return source && part.path ? (
            <InlineImage
              key={`${index}:${part.path}`}
              path={part.path}
              label={label}
              viewport={source.viewport}
            />
          ) : (
            <Fragment key={index}>{renderText(label)}</Fragment>
          );
        });
      }}
    />
  );
}

function InlineImage({
  path,
  label,
  viewport,
}: {
  path: string;
  label: string;
  viewport: ChatImageScope['viewport'];
}) {
  const { session } = useConnection();
  const { theme } = useTheme();
  const view = useRef<View>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (view.current) return viewport.observe(view.current, setVisible);
  }, [viewport]);

  return (
    <View
      ref={view}
      collapsable={false}
      style={[styles.frame, { backgroundColor: theme.colors.surfaceSubtle }]}
    >
      {visible ? (
        <ImagePreview
          key={session?.epoch}
          transport={session?.transport}
          path={path}
          label={label}
        />
      ) : null}
    </View>
  );
}

function ImagePreview({
  transport,
  path,
  label,
}: {
  transport: ActiveSessionContext['transport'] | undefined;
  path: string;
  label: string;
}) {
  const { theme } = useTheme();
  const { t } = useLocale();
  const [uri, setUri] = useState<string | null>();
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!transport) return;
    const cached = attempt === 0 && cachedImage(transport, path);
    if (cached) {
      setUri(cached);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void readChatInlineImage(
      path,
      (url, options) => transport.fetchBinaryBase64(url, options),
      signal,
    )
      .then(({ mimeType, base64 }) => {
        if (!signal.aborted) setUri(`data:${mimeType};base64,${base64}`);
      })
      .catch(() => {
        if (!signal.aborted) setUri(null);
      });
    return () => controller.abort();
  }, [transport, path, attempt]);

  if (!transport || uri === null) {
    return (
      <Pressable
        disabled={!transport}
        accessibilityRole="button"
        style={styles.center}
        onPress={() => {
          setUri(undefined);
          setAttempt((count) => count + 1);
        }}
      >
        <Text numberOfLines={1} style={[theme.typography.meta, { color: theme.colors.inkMuted }]}>
          {label} · {t('chat.imageUnavailable')}
        </Text>
        {transport ? (
          <Text style={[theme.typography.meta, { color: theme.colors.calloutBar }]}>
            {t('common.retry')}
          </Text>
        ) : null}
      </Pressable>
    );
  }
  if (!uri) return <ActivityIndicator color={theme.colors.calloutBar} />;

  const close = () => setOpen(false);
  return (
    <>
      <Pressable
        style={styles.fill}
        accessibilityRole="imagebutton"
        accessibilityLabel={label}
        onPress={() => setOpen(true)}
      >
        <Image
          source={{ uri }}
          style={styles.fill}
          resizeMode="contain"
          onLoad={() => cacheImage(transport, path, uri)}
          onError={() => setUri(null)}
        />
      </Pressable>
      {open ? (
        <Modal animationType="fade" onRequestClose={close}>
          <SafeAreaProvider>
            <Screen
              header={
                <AppBar
                  title={label}
                  right={
                    <IconButton
                      icon="close"
                      accessibilityLabel={t('common.close')}
                      onPress={close}
                    />
                  }
                />
              }
            >
              <ScrollView
                contentContainerStyle={styles.fill}
                maximumZoomScale={5}
                minimumZoomScale={1}
              >
                <Image
                  source={{ uri }}
                  style={styles.fill}
                  resizeMode="contain"
                  accessibilityLabel={label}
                />
              </ScrollView>
            </Screen>
          </SafeAreaProvider>
        </Modal>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  frame: {
    minWidth: 144,
    height: 208,
    justifyContent: 'center',
    borderRadius: 12,
    overflow: 'hidden',
    marginVertical: 4,
  },
  fill: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 4, padding: 8 },
});
