import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { WebView } from 'react-native-webview';
import type { ArtifactPreview } from '@hi-harness/contracts';
import { canDownloadFile, fileSizeLabel, reportShell } from '@hi-harness/client-sdk';
import type { MobileFile } from './export-filename';
import { useTheme } from '../../theme/theme';
import { useLocale } from '../../i18n/locale';
import { useChatCoordinator } from '../../session/chat-coordinator';
import { AppBar, Button, IconButton, MobileIcon } from '../../ui';
import { MarkdownView } from '../../ui/MarkdownView';
import { ChatImage } from '../chat/ChatImage';
import { safeExportFilename } from './export-filename';

export function ArtifactPreviewScreen({
  conversationId,
  artifact,
  onBack,
}: {
  conversationId: string;
  artifact: MobileFile;
  onBack(): void;
}) {
  const { theme } = useTheme();
  const { t } = useLocale();
  const { client } = useChatCoordinator();

  const [preview, setPreview] = useState<ArtifactPreview | null>(null);
  const [action, setAction] = useState<{ download?: boolean }>({});
  const download = action.download ?? !!artifact.openExternally;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [pdf, setPdf] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let pdfFile: File | undefined;
    setError(false);
    setLoading(true);
    setSharing(download);
    setPdf(undefined);
    async function open() {
      if (!client) throw new Error('Disconnected');
      const result = await client.readChatFile(conversationId, artifact, {
        download,
        signal,
        onAutoDownload: () => setSharing(true),
      });
      if (signal.aborted) return;
      if (result.kind === 'pdf' || result.kind === 'download') {
        const name =
          result.kind === 'download' ? result.name : safeExportFilename(artifact, result);
        const key = 'preview-' + Date.now() + '-' + Math.random().toString(36).slice(2);
        if (result.kind === 'pdf' && Platform.OS === 'ios') {
          pdfFile = new File(Paths.cache, key + '-' + name);
          pdfFile.write(result.base64, { encoding: 'base64' });
          setPdf(pdfFile.uri);
        } else {
          setSharing(true);
          if (!(await Sharing.isAvailableAsync())) throw new Error('Sharing unavailable');
          if (signal.aborted) return;
          // The system share sheet uses the last path component as the suggested filename.
          const directory = new Directory(Paths.cache, key);
          directory.create();
          try {
            const temp = new File(directory, name);
            temp.write(result.base64, { encoding: 'base64' });
            await Sharing.shareAsync(temp.uri, {
              mimeType: result.mimeType,
              dialogTitle: artifact.title,
            });
          } finally {
            if (directory.exists) directory.delete();
          }
          if (signal.aborted) return;
        }
      }
      setPreview(result);
    }
    void open()
      .catch(() => {
        if (!signal.aborted) setError(true);
      })
      .finally(() => {
        if (!signal.aborted) {
          setLoading(false);
          setSharing(false);
        }
      });
    return () => {
      controller.abort();
      if (pdfFile?.exists) pdfFile.delete();
    };
  }, [artifact, action, client, conversationId, download]);

  const imageUri =
    preview?.kind === 'image' ? 'data:' + preview.mimeType + ';base64,' + preview.base64 : '';
  const canShareFile = preview && (canDownloadFile(preview) || preview.kind === 'download');
  const retry = <Button label={t('common.retry')} onPress={() => setAction({ ...action })} />;
  const handleShare = () => setAction({ download: true });
  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.canvas }]}
      edges={['top', 'bottom']}
    >
      <AppBar
        title={artifact.title || t('chat.artifactPreview')}
        left={
          <IconButton icon="chevron-left" onPress={onBack} accessibilityLabel={t('common.back')} />
        }
        right={
          canShareFile && !loading ? (
            <IconButton
              icon="share"
              onPress={handleShare}
              accessibilityLabel={t('chat.openOther')}
            />
          ) : undefined
        }
      />

      {loading ? (
        <View style={styles.centered}>
          <ActivityIndicator color={theme.colors.calloutBar} />
          <Text style={{ color: theme.colors.inkMuted }}>
            {t(sharing ? 'chat.fileDownloading' : 'common.loading')}
          </Text>
        </View>
      ) : error ? (
        <View style={styles.centeredPad}>
          <Text style={[styles.errorText, { color: theme.colors.danger }]}>
            {t('chat.fileReadError')}
          </Text>
          {retry}
        </View>
      ) : !preview ? null : preview.kind === 'html' || (preview.kind === 'pdf' && pdf) ? (
        <View style={styles.webviewWrap}>
          <WebView
            // A whitelist miss opens the OS browser in RN WebView. Route all requests to our deny-by-default handler.
            originWhitelist={['*']}
            onShouldStartLoadWithRequest={({ url }) =>
              pdf ? url === pdf : url === 'about:blank' || url === 'about:srcdoc'
            }
            onOpenWindow={() => {}}
            onError={() => setError(true)}
            javaScriptEnabled={preview.kind === 'html'}
            javaScriptCanOpenWindowsAutomatically={false}
            setSupportMultipleWindows
            allowFileAccess={false}
            allowUniversalAccessFromFileURLs={false}
            allowFileAccessFromFileURLs={false}
            sharedCookiesEnabled={false}
            domStorageEnabled={false}
            thirdPartyCookiesEnabled={false}
            allowsLinkPreview={false}
            mixedContentMode="never"
            cacheEnabled={false}
            incognito
            {...(pdf && { allowingReadAccessToURL: pdf })}
            source={
              preview.kind === 'html'
                ? { html: reportShell(preview.content), baseUrl: 'about:blank' }
                : { uri: pdf! }
            }
            style={styles.webview}
          />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.scroll}>
          {'summary' in artifact && artifact.summary ? (
            <Text style={[styles.summary, { color: theme.colors.inkSecondary }]}>
              {artifact.summary}
            </Text>
          ) : null}

          {preview.kind === 'markdown' ? (
            <MarkdownView content={preview.content} />
          ) : preview.kind === 'text' ? (
            <View
              style={[
                styles.codeBox,
                { backgroundColor: theme.colors.surfaceSubtle, borderColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.codeText, { color: theme.colors.inkStrong }]} selectable>
                {preview.content}
              </Text>
            </View>
          ) : preview.kind === 'image' ? (
            <ChatImage
              image={{
                uri: imageUri,
                label: artifact.title || t('chat.image'),
                sourceKey:
                  'artifact:' +
                  conversationId +
                  ':' +
                  ('id' in artifact ? artifact.id : artifact.messageId + ':' + artifact.offset),
              }}
            >
              <Image
                source={{ uri: imageUri }}
                style={[styles.previewImage, { backgroundColor: theme.colors.surfaceSubtle }]}
                resizeMode="contain"
              />
            </ChatImage>
          ) : preview.kind === 'download' || preview.kind === 'pdf' || preview.kind === 'audio' ? (
            <View
              style={[
                styles.cardBox,
                { backgroundColor: theme.colors.surfaceSubtle, borderColor: theme.colors.border },
              ]}
            >
              <MobileIcon name="file" size={24} color={theme.colors.inkStrong} />
              <Text style={[styles.cardTitle, { color: theme.colors.inkStrong }]}>
                {artifact.title}
              </Text>
              <Button
                label={t('chat.openOther')}
                variant="primary"
                disabled={sharing}
                onPress={() => void handleShare()}
              />
            </View>
          ) : preview.kind === 'link' ? (
            <View
              style={[
                styles.cardBox,
                { backgroundColor: theme.colors.surfaceSubtle, borderColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.cardTitle, { color: theme.colors.inkStrong }]}>
                {preview.url}
              </Text>
              <Button
                label={t('chat.openLink')}
                variant="primary"
                onPress={() => void Linking.openURL(preview.url)}
              />
            </View>
          ) : (
            <View
              style={[
                styles.cardBox,
                { backgroundColor: theme.colors.surfaceSubtle, borderColor: theme.colors.border },
              ]}
            >
              <MobileIcon name="info" size={24} color={theme.colors.inkMuted} />
              <Text style={[styles.unavailableText, { color: theme.colors.inkSecondary }]}>
                {preview.reasonCode === 'too_large' && preview.actualBytes !== undefined
                  ? t('chat.fileTooLarge', { size: fileSizeLabel(preview.actualBytes) })
                  : t('chat.fileReadError')}
              </Text>
              {preview.reasonCode !== 'too_large' && retry}
            </View>
          )}
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  centered: { gap: 12, flex: 1, alignItems: 'center', justifyContent: 'center' },
  centeredPad: {
    gap: 12,
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  errorText: { fontSize: 14, textAlign: 'center' },
  scroll: { padding: 20, paddingBottom: 40, gap: 14 },
  summary: { fontSize: 14, lineHeight: 20 },
  codeBox: {
    padding: 14,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  codeText: {
    fontFamily: 'Courier',
    fontSize: 12.5,
    lineHeight: 19,
  },
  previewImage: {
    width: '100%',
    height: 360,
    borderRadius: 12,
  },
  cardBox: {
    padding: 20,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 12,
    alignItems: 'flex-start',
  },
  cardTitle: { fontSize: 15, fontWeight: '600' },
  unavailableText: { fontSize: 14, lineHeight: 20 },
  webviewWrap: { flex: 1 },
  webview: { flex: 1 },
});
