import {
  canDownloadFile,
  fileBlob,
  fileSizeLabel,
  reportDocument,
  saveBrowserFile,
  type ChatFileOptions,
} from '@hi-harness/client-sdk';
import { desktopBridge } from '../../../host/desktop-bridge.js';
import { attachmentRequest } from '../attachments.js';
import { chatPreviewPolicy, previewUrl } from '../../../host/preview-policy.js';
import { FeedbackToast } from '../../../ui/result-toast.js';
import type { ImageSource } from '../../../host/chat-client.js';
import { previewChatImage } from '../chat-image.js';
import { t } from '../../../i18n/locale.js';
import { LoadingLabel } from '../../../ui/loading.js';
import { useEffect, useMemo, useState } from 'react';
import {
  FILE_DOWNLOAD_MAX_BYTES,
  deviceFilePolicy,
  type ArtifactPreview,
  type ConversationArtifact,
} from '@hi-harness/contracts';
import { NativePreview } from './native-preview.js';
import { ArtifactMenu } from './artifact-menu.js';
import { IconButton, Icon } from '../../../ui/components.js';
import type { FileScope, ChatFileSource } from '../../../host/native-channels.js';
import { FileReference, MessageMarkdown, type MessageLink } from '../messages/message-markdown.js';

export { artifactsByMessage } from '@hi-harness/client-sdk';

export function ArtifactCards({
  artifacts,
  conversationId,
  onOpen,
  onQuote,
  onAddFile,
}: {
  artifacts: readonly ConversationArtifact[];
  conversationId: string;
  onOpen(artifact: ConversationArtifact): void;
  onQuote?: (() => void) | undefined;
  onAddFile?: ((path: string, source: ChatFileSource) => void) | undefined;
}) {
  const [error, setError] = useState('');
  return (
    <div className="artifact-cards" aria-label={t('desktop.artifacts.currentRun')}>
      {artifacts.map((artifact) => (
        <ArtifactMenu
          key={artifact.id}
          artifact={artifact}
          conversationId={conversationId}
          onPreview={() => onOpen(artifact)}
          onQuote={onQuote}
          onAddFile={onAddFile}
          onError={(message) => setError(message ? `${artifact.title}：${message}` : '')}
        >
          <button
            type="button"
            className="artifact-card-main"
            onClick={() => onOpen(artifact)}
            aria-label={
              artifact.path && !deviceFilePolicy(artifact.path)
                ? artifact.title
                : t('desktop.artifacts.previewTitle', { name: String(artifact.title) })
            }
          >
            <span className="artifact-card-icon">
              <Icon name="file" />
            </span>
            <span className="artifact-card-copy">
              <strong>{artifact.title}</strong>
              <span>
                {artifact.summary ||
                  (artifact.path && !deviceFilePolicy(artifact.path)
                    ? t('desktop.artifacts.download')
                    : t('desktop.artifacts.clickToPreview'))}
              </span>
              <small>{(artifact.subtype || artifact.type).toUpperCase()}</small>
            </span>
          </button>
        </ArtifactMenu>
      ))}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </div>
  );
}

function PdfPreview({
  file,
  title,
}: {
  file: Extract<ArtifactPreview, { kind: 'pdf' }>;
  title: string;
}) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const object = URL.createObjectURL(fileBlob(file));
    setUrl(object);
    return () => URL.revokeObjectURL(object);
  }, [file]);
  return url ? (
    <iframe className="artifact-frame" title={title} src={url} referrerPolicy="no-referrer" />
  ) : null;
}

export function ArtifactPreviewContent({
  preview,
  title,
  fileScope,
  onOpenImage,
}: {
  preview: ArtifactPreview;
  title: string;
  fileScope?: FileScope | undefined;
  onOpenImage?: () => void;
}) {
  if (preview.kind === 'pdf') return <PdfPreview file={preview} title={title} />;
  if (preview.kind === 'download') return null;
  if (preview.kind === 'markdown')
    return <MessageMarkdown text={preview.content} {...fileScope} renderImage={(_, alt) => alt} />;
  if (preview.kind === 'text') return <pre className="artifact-text">{preview.content}</pre>;
  if (preview.kind === 'html')
    return (
      <iframe
        className="artifact-frame"
        title={title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        src="./report-preview.html"
        onLoad={(event) =>
          event.currentTarget.contentWindow?.postMessage(reportDocument(preview.content), '*')
        }
      />
    );
  if (preview.kind === 'audio')
    return (
      <audio
        aria-label={title}
        controls
        preload="metadata"
        src={'data:audio/wav;base64,' + preview.base64}
      />
    );
  if (preview.kind === 'image') {
    const image = (
      <img
        className="artifact-image"
        alt={title}
        src={`data:${preview.mimeType};base64,${preview.base64}`}
      />
    );
    return onOpenImage ? (
      <button
        type="button"
        className="artifact-image-open"
        aria-label={t('desktop.artifacts.imagePreviewTitle', { name: String(title) })}
        onClick={onOpenImage}
      >
        {image}
      </button>
    ) : (
      image
    );
  }
  if (preview.kind === 'link')
    return (
      <div className="artifact-external">
        <p>{t('desktop.artifacts.external')}</p>
        <a href={preview.url} target="_blank" rel="noreferrer">
          {t('desktop.artifacts.openOriginalLink')}
        </a>
      </div>
    );
  const localizedUnavailable = (() => {
    switch (preview.reasonCode) {
      case 'unsupported_type':
        return t('desktop.artifacts.unavailableUnsupportedType');
      case 'not_found':
        return t('desktop.artifacts.unavailableNotFound');
      case 'too_large':
        return preview.actualBytes !== undefined && preview.maxBytes === FILE_DOWNLOAD_MAX_BYTES
          ? t('desktop.artifacts.fileLimit', { size: fileSizeLabel(preview.actualBytes) })
          : t('desktop.artifacts.unavailableTooLarge');
      case 'invalid_path':
        return t('desktop.artifacts.unavailableInvalidPath');
      case 'invalid_utf8':
        return t('desktop.artifacts.unavailableInvalidUtf8');
      case 'missing_or_unauthorized':
        return t('desktop.artifacts.unavailableMissingOrUnauthorized');
      case 'preview_service_unavailable':
        return t('desktop.artifacts.unavailableServiceUnavailable');
      case 'invalid_url':
        return t('desktop.artifacts.unavailableInvalidUrl');
      case 'unsupported_protocol':
        return t('desktop.artifacts.unavailableUnsupportedProtocol');
      case 'no_local_preview':
        return t('desktop.artifacts.unavailableNoLocalPreview');
      default:
        return preview.reason;
    }
  })();
  return <p role="status">{localizedUnavailable}</p>;
}

export type ChatPreview =
  | ConversationArtifact
  | MessageLink
  | { title: string; image: ImageSource }
  | { title: string; path: string; attachmentId: string };

export function chatPreviewKey(item: ChatPreview) {
  if ('image' in item) return 'image:' + (item.image.route ?? item.image.filePath);
  if ('attachmentId' in item) return 'attachment:' + item.attachmentId;
  if ('id' in item) return 'artifact:' + item.id;
  if ('webUrl' in item) return 'web:' + item.webUrl;
  return 'file:' + item.messageId + ':' + item.offset;
}

export function addPreviewTab(tabs: ChatPreview[], next: ChatPreview) {
  const key = chatPreviewKey(next);
  const found = tabs.findIndex((tab) => chatPreviewKey(tab) === key);
  if (found < 0) return [...tabs, next];
  return tabs.map((tab, index) => (index === found ? next : tab));
}

export function ArtifactPreviewPanel({
  conversationId,
  artifact,
}: {
  conversationId: string;
  artifact: ChatPreview;
}) {
  const path = 'path' in artifact ? artifact.path : undefined;
  const web = 'webUrl' in artifact;
  const fileScope: ChatFileSource | undefined =
    web || 'image' in artifact
      ? undefined
      : 'attachmentId' in artifact
        ? { attachmentId: artifact.attachmentId }
        : 'id' in artifact
          ? { conversationId, artifactId: artifact.id }
          : { conversationId, messageId: artifact.messageId };
  const [preview, setPreview] = useState<ArtifactPreview>();
  const nativeDocument = Boolean(
    path && 'attachmentId' in artifact && chatPreviewPolicy(path)?.kind === 'document',
  );
  const url = web
    ? previewUrl(artifact.webUrl)
    : preview?.kind === 'link'
      ? previewUrl(preview.url)
      : undefined;
  const [host, setHost] = useState('');
  const target = useMemo(() => {
    if (url) return { url: url.href };
    if (nativeDocument && path && fileScope) return { path, ...fileScope };
    return undefined;
  }, [url?.href, nativeDocument, path, conversationId, artifact]);
  const [error, setError] = useState('');
  const [expandedImage, setExpandedImage] = useState(false);
  const [source, setSource] = useState(false);
  const [revision, setRevision] = useState(0);
  const [options, request] = useState<ChatFileOptions>({});
  const [downloading, setDownloading] = useState(false);
  const retry = () => request({ ...options });
  useEffect(() => {
    setExpandedImage(false);
    if (!options.download) setPreview(undefined);
    setError('');
    setHost('');
    setDownloading(!!options.download);
    if (web || nativeDocument || 'attachmentId' in artifact) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      if ('attachmentId' in artifact || 'webUrl' in artifact) return;
      const value =
        'image' in artifact
          ? await previewChatImage(artifact.image, revision > 0)
          : await import('../../../host/chat-client.js').then(({ client }) =>
              client.readChatFile(conversationId, artifact, {
                ...options,
                signal,
                onAutoDownload: () => setDownloading(true),
              }),
            );
      if (signal.aborted) return;
      if (value.kind === 'download') {
        if (desktopBridge())
          await attachmentRequest('saveChatDownload', { name: value.name, base64: value.base64 });
        else saveBrowserFile(value);
        if (!signal.aborted && !options.download)
          setPreview({ kind: 'unavailable', reasonCode: 'unsupported_type', reason: '' });
      } else setPreview(value);
    }
    void load()
      .catch(() => {
        if (!signal.aborted) setError(t('desktop.artifacts.readFailed'));
      })
      .finally(() => {
        if (!signal.aborted) setDownloading(false);
      });
    return () => controller.abort();
  }, [conversationId, artifact, revision, nativeDocument, options]);
  return (
    <section className="artifact-preview" aria-label={t('desktop.artifacts.preview')}>
      <header>
        {url ? (
          <>
            <span dir="ltr" data-ui-tooltip={url.href}>
              {host || url.host}
            </span>
            <a href={url.href} rel="noreferrer" data-ui-tooltip={url.href}>
              {t('desktop.artifacts.openOriginalLink')}
            </a>
          </>
        ) : path ? (
          <div className="preview-path message-markdown">
            <FileReference path={path} fileScope={fileScope} toolbar>
              <bdi>
                {path.replaceAll('\\', '/').split('/').filter(Boolean).slice(-2).join(' / ')}
              </bdi>
            </FileReference>
          </div>
        ) : (
          <span>{artifact.title}</span>
        )}
        {preview && !('image' in artifact) && canDownloadFile(preview) && (
          <button
            type="button"
            className="preview-mode"
            disabled={downloading}
            onClick={() => request({ download: true })}
          >
            {t('desktop.artifacts.download')}
          </button>
        )}
        {(preview?.kind === 'markdown' || preview?.kind === 'html') && (
          <button
            type="button"
            className="preview-mode"
            aria-pressed={source}
            onClick={() => setSource(!source)}
          >
            {source ? t('desktop.artifacts.previewAction') : t('desktop.artifacts.viewSource')}
          </button>
        )}
        <IconButton
          icon="refresh"
          label={t('desktop.artifacts.refreshPreview')}
          onClick={() => {
            request({});
            setRevision((value) => value + 1);
          }}
        />
      </header>
      {target ? (
        <NativePreview key={revision} target={target} onHost={setHost} />
      ) : web || preview?.kind === 'link' ? (
        <p role="status">{t('desktop.artifacts.unavailableInvalidUrl')}</p>
      ) : (
        <div
          key={revision}
          className="artifact-preview-body"
          data-zoomed={expandedImage}
          data-kind={
            source && (preview?.kind === 'markdown' || preview?.kind === 'html')
              ? 'text'
              : preview?.kind
          }
        >
          {'summary' in artifact && artifact.summary && (
            <p className="artifact-summary">{artifact.summary}</p>
          )}
          {'appCode' in artifact && artifact.appCode && (
            <p className="artifact-location">
              {t('desktop.artifacts.appId', { code: artifact.appCode })}
            </p>
          )}
          {downloading ? (
            <p role="status">
              <LoadingLabel>{t('desktop.artifacts.downloading')}</LoadingLabel>
            </p>
          ) : error ? (
            <>
              <FeedbackToast tone="danger">{error}</FeedbackToast>
              <button type="button" onClick={retry}>
                {t('desktop.artifacts.retry')}
              </button>
            </>
          ) : preview?.kind === 'unavailable' && canDownloadFile(preview) ? (
            <p role="status">{t('desktop.artifacts.downloadOnly')}</p>
          ) : source && (preview?.kind === 'markdown' || preview?.kind === 'html') ? (
            <pre className="artifact-text">{preview.content}</pre>
          ) : preview ? (
            <>
              <ArtifactPreviewContent
                preview={preview}
                fileScope={fileScope && 'conversationId' in fileScope ? fileScope : undefined}
                title={artifact.title}
                onOpenImage={() => setExpandedImage((value) => !value)}
              />
              {preview.kind === 'unavailable' && preview.reasonCode !== 'too_large' && (
                <button type="button" onClick={retry}>
                  {t('desktop.artifacts.retry')}
                </button>
              )}
            </>
          ) : (
            <p role="status">
              <LoadingLabel>{t('desktop.artifacts.loading')}</LoadingLabel>
            </p>
          )}
        </div>
      )}
    </section>
  );
}
