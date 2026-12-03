import { t } from '../../i18n/locale.js';
import { MessageMarkdown } from './messages/message-markdown.js';
import './followups.css';

export function EvidenceLinks({ refs }: { refs: readonly string[] }) {
  const sources = refs.filter((ref) => ref.trim());
  if (!sources.length) return null;

  return (
    <details className="followup-evidence ui-disclosure">
      <summary>{t('desktop.followupLinks.summary', { count: sources.length })}</summary>
      {sources.map((ref, index) => (
        <div key={index}>
          <MessageMarkdown text={/^https?:\/\/\S+$/.test(ref) ? `[${ref}](${ref})` : ref} />
        </div>
      ))}
    </details>
  );
}
