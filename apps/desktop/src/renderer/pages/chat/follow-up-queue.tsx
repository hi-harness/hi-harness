import { useEffect, useRef, useState } from 'react';
import type { ChatMessage, RuntimeControlReceipt } from '@hi-harness/contracts';
import { extractAttachmentLinks } from '@hi-harness/contracts/chat-attachment';
import { t } from '../../i18n/locale.js';
import './follow-up-queue.css';

function preview(message: ChatMessage) {
  const text = message.text.includes('/.hh-attachments/')
    ? extractAttachmentLinks(message.text).text
    : message.text;
  return (
    text.trim() ||
    message.attachments?.[0]?.name ||
    message.quote?.text.trim() ||
    t('desktop.followUp.saved')
  );
}

export function FollowUpQueue({
  items,
  runId,
  steer,
  refresh,
  report,
}: {
  items: readonly { id: string; message?: ChatMessage }[];
  runId: string | undefined;
  steer(runId: string, messageId: string): Promise<Pick<RuntimeControlReceipt, 'status'>>;
  refresh(): void;
  report(message: string): void;
}) {
  const [pending, setPending] = useState<string>();
  const [unavailable, setUnavailable] = useState<ReadonlySet<string>>(() => new Set());
  const mounted = useRef(true);
  const sending = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function send(id: string) {
    if (!runId || sending.current || unavailable.has(id)) return;
    sending.current = true;
    setPending(id);
    try {
      const { status } = await steer(runId, id);
      if (!mounted.current) return;
      if (status === 'not_supported') {
        setUnavailable((previous) => new Set([...previous, id]));
        report(t('desktop.followUp.rejected'));
      } else if (status === 'unknown') report(t('desktop.followUp.unknown'));
    } catch {
      if (mounted.current) report(t('desktop.followUp.refresh'));
    } finally {
      sending.current = false;
      if (mounted.current) {
        setPending(undefined);
        refresh();
      }
    }
  }

  if (!items.length) return null;
  return (
    <section className="follow-up-queue" aria-label={t('desktop.followUp.title')}>
      <div className="follow-up-heading" aria-live="polite">
        {t('desktop.followUp.title')} · {items.length}
      </div>
      <ol>
        {items.map(({ id, message }, index) => {
          const label = message ? preview(message) : t('desktop.followUp.earlier');
          return (
            <li key={id}>
              <span className="follow-up-index" aria-hidden="true">
                {index + 1}
              </span>
              <span className="follow-up-line" title={label}>
                {label}
              </span>
              {message && runId && !unavailable.has(id) && (
                <button
                  type="button"
                  className="button button--sm button--secondary"
                  disabled={Boolean(pending)}
                  aria-label={t('desktop.followUp.steerItem', { position: String(index + 1) })}
                  data-ui-tooltip={t('desktop.followUp.steerHint')}
                  onClick={() => void send(id)}
                >
                  {pending === id ? t('desktop.followUp.steering') : t('desktop.followUp.steer')}
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
