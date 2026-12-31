import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ArtifactPreview } from '@hi-harness/contracts';
import {
  canDownloadFile,
  fileBlob,
  fileSizeLabel,
  reportDocument,
  saveBrowserFile,
  type ChatFileReference,
  type ChatFileOptions,
} from '@hi-harness/client-sdk';
import type { Runtime } from './runtime';
import { Icon, MarkdownView, useCopy } from './ui/index';

export type FileTarget = ChatFileReference & { title: string; share?: boolean };

export function FileButton({
  target,
  open,
  children,
}: {
  target: FileTarget;
  open(target: FileTarget): void;
  children?: ReactNode;
}) {
  return (
    <button
      className={children ? 'file-link' : 'file-chip'}
      onClick={() => open(target)}
      onContextMenu={(event) => {
        event.preventDefault();
        open({ ...target, share: true });
      }}
    >
      {children || target.title}
    </button>
  );
}

function Pdf({ file, title }: { file: Extract<ArtifactPreview, { kind: 'pdf' }>; title: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const object = URL.createObjectURL(fileBlob(file));
    setUrl(object);
    return () => URL.revokeObjectURL(object);
  }, [file]);
  return url ? <iframe title={title} src={url} referrerPolicy="no-referrer" /> : null;
}

export function FilePreview({
  target,
  conversationId,
  read,
  close,
}: {
  target: FileTarget;
  conversationId: string;
  read: NonNullable<Runtime['readChatFile']>;
  close(): void;
}) {
  const t = useCopy();
  const dialog = useRef<HTMLDialogElement>(null);
  const [options, request] = useState<ChatFileOptions>({ download: !!target.share });
  const [file, setFile] = useState<ArtifactPreview>();
  const [busy, setBusy] = useState(true);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState(false);
  const [share, setShare] = useState<File>();
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setDownloading(!!options.download);
    setError(false);
    void read(conversationId, target, {
      ...options,
      signal: controller.signal,
      onAutoDownload: () => setDownloading(true),
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (result.kind === 'download') {
          if (target.share && navigator.canShare) {
            const content = new File([fileBlob(result)], result.name, { type: result.mimeType });
            if (navigator.canShare({ files: [content] })) {
              setShare(content);
              return;
            }
          }
          saveBrowserFile(result);
          if (!file || target.share || file.kind === 'unavailable') dialog.current?.close();
        } else setFile(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [conversationId, target, options, read]);

  const download = t('下载', 'Download');
  const retry = <button onClick={() => request({ ...options })}>{t('重试', 'Retry')}</button>;
  function content() {
    if (busy)
      return (
        <p role="status">
          {downloading ? t('正在下载…', 'Downloading…') : t('正在加载预览…', 'Loading preview…')}
        </p>
      );
    if (error)
      return (
        <div role="alert">
          {t('文件读取失败。', 'Could not read the file.')}
          {retry}
        </div>
      );
    if (share)
      return (
        <button
          onClick={() =>
            void navigator.share({ files: [share] }).catch((e) => {
              if (e.name !== 'AbortError') setError(true);
            })
          }
        >
          {t('用其他应用打开', 'Open with another app')}
        </button>
      );
    if (!file) return null;
    switch (file.kind) {
      case 'markdown':
        return <MarkdownView source={file.content} />;
      case 'text':
        return <pre>{file.content}</pre>;
      case 'image':
        return <img src={'data:' + file.mimeType + ';base64,' + file.base64} alt={target.title} />;
      case 'pdf':
        return <Pdf file={file} title={target.title} />;
      case 'html':
        return (
          <iframe
            title={target.title}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            src="./report-preview.html"
            onLoad={(event) =>
              event.currentTarget.contentWindow?.postMessage(reportDocument(file.content), '*')
            }
          />
        );
      case 'link':
        return (
          <a target="_blank" href={file.url} rel="noopener noreferrer">
            {file.url}
          </a>
        );
      case 'unavailable': {
        const size = fileSizeLabel(file.actualBytes ?? 0);
        if (file.reasonCode === 'too_large')
          return (
            <p role="status">
              {t(
                '文件大小为 ' + size + '，暂不支持超过 10 MiB 的文件。',
                'This file is ' + size + '. Files over 10 MiB are not supported yet.',
              )}
            </p>
          );
        if (canDownloadFile(file))
          return (
            <p role="status">
              {t(
                '无法预览此格式，请下载原文件。',
                'Preview unavailable. Download the original file.',
              )}
            </p>
          );
        return (
          <div role="alert">
            {t('文件不可用或没有访问权限。', 'File unavailable or access denied.')}
            {retry}
          </div>
        );
      }
    }
  }
  return (
    <dialog
      ref={dialog}
      className="file-preview"
      aria-label={target.title}
      onClose={() => {
        if (!dialog.current?.open) close();
      }}
    >
      <header>
        <strong>{target.title}</strong>
        {file && !busy && !share && canDownloadFile(file) && (
          <button onClick={() => request({ download: true })}>{download}</button>
        )}
        <button aria-label={t('关闭', 'Close')} onClick={() => dialog.current?.close()}>
          <Icon name="close" />
        </button>
      </header>
      <div className="file-preview-body">{content()}</div>
    </dialog>
  );
}
