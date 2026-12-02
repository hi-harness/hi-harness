import { t } from './locale.js';
import { MessageMarkdown } from './message-markdown.js';
import './followups.css';

export function EvidenceLinks({ refs }: { refs: readonly string[] }) {
  return (
    <details className="followup-evidence">
      <summary>{t('desktop.followupLinks.summary', { count: refs.length })}</summary>
      {refs.length ? (
        refs.map((ref, index) => (
          <div key={index}>
            <MessageMarkdown text={/^https?:\/\/\S+$/.test(ref) ? `[${ref}](${ref})` : ref} />
          </div>
        ))
      ) : (
        <p>{t('desktop.followupLinks.empty')}</p>
      )}
    </details>
  );
}
