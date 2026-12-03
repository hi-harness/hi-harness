import { FeedbackToast } from '../../ui/result-toast.js';
import { t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useId, useState } from 'react';
import { Button } from '@heroui/react/button';
import { Label } from '@heroui/react/label';
import { Radio } from '@heroui/react/radio';
import { RadioGroup } from '@heroui/react/radio-group';
import { TextArea } from '@heroui/react/textarea';
import { Icon, IconButton } from '../../ui/components.js';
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
          <IconButton
            icon="close"
            label={t('desktop.userQuestion.collapse')}
            title=""
            onClick={onDismiss}
          />
        </div>
        <h2 id={`${id}-title`}>{question.question}</h2>
        <RadioGroup
          className="user-question-options"
          name={id}
          aria-label={t('desktop.userQuestion.instructions')}
          value={typeof selected === 'number' ? String(selected) : null}
          isDisabled={busy}
          onChange={(value) => {
            setSelected(Number(value));
            setOther('');
          }}
        >
          {question.options.map((option, index) => (
            <Radio key={option.label} value={String(index)}>
              <Radio.Content className="user-question-option" data-ui-tooltip={option.description}>
                <span className="user-question-number" aria-hidden="true">
                  {index + 1}
                </span>
                <Label className="user-question-copy">
                  <strong>
                    {option.label}
                    {option.recommended && <small>{t('desktop.userQuestion.recommended')}</small>}
                  </strong>
                </Label>
                <span className="user-question-check" aria-hidden="true">
                  <Icon name="check" />
                </span>
              </Radio.Content>
            </Radio>
          ))}
        </RadioGroup>
        <footer className="user-question-footer">
          <TextArea
            className="user-question-input"
            variant="secondary"
            fullWidth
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
            <Button
              type="button"
              variant="secondary"
              className="pill user-question-skip"
              isDisabled={busy}
              onPress={() => onAnswer({ kind: 'skip' })}
            >
              {t('desktop.userQuestion.skip')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              className="pill primary user-question-send"
              isDisabled={!answer || busy}
            >
              {busy ? (
                <LoadingLabel>{t('desktop.userQuestion.sending')}</LoadingLabel>
              ) : (
                actionLabel
              )}
            </Button>
          </div>
        </footer>
        {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      </form>
    </section>
  );
}
