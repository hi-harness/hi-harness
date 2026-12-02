import { useRef, useState } from 'react';
import {
  genericFormSchema,
  genericFormTemplateId,
  type CardResponse,
  type ChatCard,
} from '@hh/contracts';
import { CardDateRange } from './card-date-range.js';
import { advanceCardTextField } from './card-keyboard.js';
import { t } from './locale.js';

// Legacy callbacks can include host metadata alongside these fields.
export const savedFormSchema = genericFormSchema.strip();
type Form = ReturnType<typeof genericFormSchema.parse>;
type Question = NonNullable<Form['questionList']>[number];
type Props = {
  card: ChatCard;
  submit(reply: CardResponse): Promise<unknown>;
  refresh(): void;
};

export function GenericFormCard(props: Props) {
  const { card } = props;
  const parsed = savedFormSchema.safeParse(card.payload.initData);
  if (card.payload.templateId !== genericFormTemplateId || !parsed.success)
    return (
      <section className="questionnaire-card" role="alert">
        {card.payload.subject} · {t('desktop.cards.unsupported')}
      </section>
    );
  return <FormFields key={card.payload.cardId} {...props} initial={parsed.data} />;
}

function FormFields({ card, submit, refresh, initial }: Props & { initial: Form }) {
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState<CardResponse>();
  const [busy, setBusy] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const sending = useRef(false);
  const response = card.response ?? submitted;
  const saved = response && savedFormSchema.safeParse({ ...initial, ...response.data });
  if (saved && !saved.success) return <p role="alert">{t('desktop.cards.unsupported')}</p>;
  const value = saved ? saved.data : draft;
  function edit(index: number, patch: Partial<Question>) {
    setDraft((current) => ({
      ...current,
      questionList: current.questionList!.map((q, i) => (i === index ? { ...q, ...patch } : q)),
    }));
  }
  async function send(action: CardResponse['action']) {
    if (
      sending.current ||
      response ||
      (action === 'skip' && (!initial.canSkip || card.payload.interactionLock?.disallowSkip))
    )
      return;
    sending.current = true;
    setBusy(true);
    setUnconfirmed(false);
    const reply = {
      runId: card.runId,
      callId: card.callId,
      cardId: card.payload.cardId,
      action,
      data: { ...draft, canSkip: draft.canSkip ?? false } as CardResponse['data'],
    };
    try {
      await submit(reply);
      setSubmitted(reply);
    } catch {
      setUnconfirmed(true);
    } finally {
      sending.current = false;
      setBusy(false);
      refresh();
    }
  }
  return (
    <form
      className="questionnaire-card generic-form-card"
      aria-label={value.formTitle}
      onKeyDown={advanceCardTextField}
      onSubmit={(event) => {
        event.preventDefault();
        void send('submit');
      }}
    >
      <h3>{value.formTitle}</h3>
      {value.formSubtitle && <p>{value.formSubtitle}</p>}
      {value.questionList?.map((q, index) => (
        <fieldset key={index} disabled={busy || Boolean(response)}>
          <legend>{q.title}</legend>
          {q.description ? (
            <p>{q.description}</p>
          ) : (
            (q.questionType === 'single' || q.questionType === 'multiple') && (
              <p>
                {t(
                  q.questionType === 'single'
                    ? 'desktop.cards.chooseOne'
                    : 'desktop.cards.chooseMany',
                )}
              </p>
            )
          )}
          {q.questionType === 'single' || q.questionType === 'multiple' ? (
            <div className="card-choices">
              {q.options?.map((option, i) => (
                <label key={i}>
                  <input
                    type={q.questionType === 'single' ? 'radio' : 'checkbox'}
                    name={card.payload.cardId + '-' + index}
                    checked={
                      q.questionType === 'single'
                        ? q.value === option.value
                        : (q.values ?? []).includes(option.value)
                    }
                    disabled={option.disabled}
                    onChange={(event) => {
                      if (q.questionType === 'single') edit(index, { value: option.value });
                      else
                        edit(index, {
                          values: event.target.checked
                            ? [...(q.values ?? []), option.value]
                            : (q.values ?? []).filter((v) => v !== option.value),
                        });
                    }}
                  />
                  <span>{option.label}</span>
                </label>
              ))}
            </div>
          ) : q.questionType === 'date' ? (
            <CardDateRange
              start={q.startValue}
              end={q.endValue}
              disabled={busy || Boolean(response)}
              onChange={(patch) => edit(index, patch)}
            />
          ) : q.questionType === 'textarea' ? (
            <div className="card-long-answer">
              <textarea
                aria-label={q.title}
                placeholder={q.placeholder}
                value={q.value ?? ''}
                onChange={(event) => edit(index, { value: event.target.value })}
              />
              <span className="card-answer-count">
                {t('desktop.cards.characters', { count: Array.from(q.value ?? '').length })}
              </span>
            </div>
          ) : (
            <input
              type="text"
              aria-label={q.title}
              placeholder={q.placeholder}
              value={q.value ?? ''}
              onChange={(event) => edit(index, { value: event.target.value })}
            />
          )}
        </fieldset>
      ))}
      {response ? (
        <p>
          {response.action === 'skip' ? t('desktop.cards.skipped') : t('desktop.cards.submitted')}
        </p>
      ) : (
        <footer>
          {initial.canSkip && !card.payload.interactionLock?.disallowSkip && (
            <button type="button" disabled={busy} onClick={() => void send('skip')}>
              {t('desktop.cards.skip')}
            </button>
          )}
          <button type="submit" disabled={busy}>
            {busy ? t('desktop.questionnaire.submitting') : t('desktop.cards.submit')}
          </button>
        </footer>
      )}
      {unconfirmed && !response && <p role="alert">{t('desktop.cards.unconfirmed')}</p>}
    </form>
  );
}
