import { Button } from '@heroui/react/button';
import { Card } from '@heroui/react/card';
import { useEffect, useRef, useState } from 'react';
import { t } from '../../i18n/locale.js';
import { CliCode } from '../../ui/cli-code.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { KIMI_DOCS_URL, KIMI_LOGIN_COMMAND, type KimiUnavailableKind } from './kimi-status.js';

export function KimiSetupCard({
  status,
  unavailableKind,
  showBlockingToast = false,
  compact = false,
}: {
  status: 'checking' | 'ready' | 'unavailable' | 'disconnected' | 'error';
  unavailableKind?: KimiUnavailableKind | undefined;
  showBlockingToast?: boolean;
  compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<{ id: number }>();
  const [dismissedKey, setDismissedKey] = useState<string>();
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copySeq = useRef(0);

  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(KIMI_LOGIN_COMMAND);
      setCopied(true);
      setCopyError(undefined);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
      setCopyError({ id: ++copySeq.current });
    }
  }

  const blockingKind =
    showBlockingToast &&
    status === 'unavailable' &&
    (unavailableKind === 'auth' || unavailableKind === 'missing_cli')
      ? unavailableKind
      : undefined;
  const blockingMessage =
    blockingKind === 'auth'
      ? t('settings.harnessSettings.kimiAuthRequired')
      : blockingKind === 'missing_cli'
        ? t('settings.harnessSettings.kimiCliMissing')
        : undefined;

  const content = (
    <>
      <p>{t('settings.harnessSettings.kimiExternalInstallHint')}</p>
      <p>{t('settings.harnessSettings.kimiSignIn')}</p>
      <div className="cr-row cr-kimi-command">
        <CliCode>{KIMI_LOGIN_COMMAND}</CliCode>
        <Button size="sm" variant="secondary" onPress={() => void copyCommand()}>
          {t(
            copied ? 'desktop.referencePreview.copied' : 'settings.harnessSettings.kimiCopyCommand',
          )}
        </Button>
      </div>
      <p>{t('settings.harnessSettings.kimiModelDiscoveryNote')}</p>
      <p>
        <a href={KIMI_DOCS_URL} target="_blank" rel="noreferrer">
          {t('settings.harnessSettings.kimiDocsLink')}
        </a>
      </p>
      {blockingKind && blockingMessage && dismissedKey !== blockingKind && (
        <FeedbackToast blocking onDismiss={() => setDismissedKey(blockingKind)}>
          {blockingMessage}
        </FeedbackToast>
      )}
      {copyError && (
        <FeedbackToast
          event={copyError}
          tone="danger"
          onDismiss={() => setCopyError((current) => (current === copyError ? undefined : current))}
        >
          {t('settings.devices.copyFailed')}
        </FeedbackToast>
      )}
    </>
  );

  if (compact) return <div className="cr-kimi-guidance">{content}</div>;
  return (
    <div className="grouped-settings cr-groups">
      <Card className="settings-group cr-section cr-kimi-guidance">{content}</Card>
    </div>
  );
}
