import { t } from './locale.js';
import { LoadingLabel } from './loading.js';
import { useId, useState } from 'react';
import { Icon } from './components.js';
import './user-question.css';

export interface UserQuestion {
  question: string;
  options: { label: string; description: string; recommended?: boolean }[];
}
export type UserAnswer = { kind: 'answer'; text: string } | { kind: 'skip' };

/** Mounted within one conversation's composer; no global focus or keyboard handlers. */
export function UserQuestionCard({
  open,
  question,
  onAnswer,
  onDismiss,
  busy = false,
  error,
  actionLabel = t('desktop.userQuestion.send'),
  heading = t('desktop.userQuestion.needsInput'),
}: {
  open: boolean;
  busy?: boolean;
  error?: string | undefined;
  actionLabel?: string;
  heading?: string;
  question: UserQuestion;
  onAnswer: (answer: UserAnswer) => void;
  onDismiss: () => void;
}) {
  const id = useId();
  const [selected, setSelected] = useState<number | 'other'>();
  const [other, setOther] = useState('');
  const answer = selected === 'other' ? other.trim() : question.options[selected ?? -1]?.label;

  function submit() {
    if (answer && !busy) onAnswer({ kind: 'answer', text: answer });
  }

  return (
    <section
      className="user-question"
      hidden={!open}
      aria-labelledby={`${id}-title`}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          onDismiss();
        } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          submit();
        }
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="user-question-heading">
          <span>
            <Icon name="chat" />
            {heading}
          </span>
          <button
            type="button"
            className="icon-button"
            aria-label={t('desktop.userQuestion.collapse')}
            onClick={onDismiss}
          >
            <Icon name="close" />
          </button>
        </div>
        <h2 id={`${id}-title`}>{question.question}</h2>
        <fieldset className="user-question-options" disabled={busy}>
          <legend className="user-question-legend">{t('desktop.userQuestion.instructions')}</legend>
          {question.options.map((option, index) => (
            <label className="user-question-option" key={option.label} title={option.description}>
              <input
                type="radio"
                name={id}
                checked={selected === index}
                onChange={() => {
                  setSelected(index);
                  setOther('');
                }}
              />
              <span className="user-question-number" aria-hidden="true">
                {index + 1}
              </span>
              <span className="user-question-copy">
                <strong>
                  {option.label}
                  {option.recommended && <small>{t('desktop.userQuestion.recommended')}</small>}
                </strong>
              </span>
              <span className="user-question-check" aria-hidden="true">
                <Icon name="check" />
              </span>
            </label>
          ))}
        </fieldset>
        <footer className="user-question-footer">
          <textarea
            className="user-question-input"
            aria-label={t('desktop.userQuestion.other')}
            placeholder={t('desktop.userQuestion.enterAnswer')}
            disabled={busy}
            rows={1}
            value={other}
            onChange={(event) => {
              setOther(event.target.value);
              setSelected('other');
            }}
          />
          <div>
            <button
              type="button"
              className="user-question-skip"
              disabled={busy}
              onClick={() => onAnswer({ kind: 'skip' })}
            >
              {t('desktop.userQuestion.skip')}
            </button>
            <button type="submit" className="user-question-send" disabled={!answer || busy}>
              {busy ? (
                <LoadingLabel>{t('desktop.userQuestion.sending')}</LoadingLabel>
              ) : (
                actionLabel
              )}
            </button>
          </div>
        </footer>
        {error && (
          <p className="runtime-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}
