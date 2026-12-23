import { FeedbackToast } from '../../../ui/result-toast.js';
import { t } from '../../../i18n/locale.js';
import { LoadingLabel } from '../../../ui/loading.js';
import * as Popover from '@radix-ui/react-popover';
import { createPortal } from 'react-dom';
import { type ReactNode, useRef, useState } from 'react';
import type { Task, TaskConfirmationReply } from '@hi-harness/contracts';
import { TextArea } from '@heroui/react/textarea';
import { client } from '../../../host/chat-client.js';
import { MessageMarkdown } from '../messages/message-markdown.js';

export interface ReplyState {
  feedback: string;
  busy?: boolean;
  attempt?: TaskConfirmationReply;
  error?: { dismissed?: boolean };
  resolved?: boolean;
}

/** One confirmation surface shared by the task detail and the user's attention list. */
export function TaskConfirmationPanel({
  task,
  draft,
  summaryShown,
  actionsInDetail,
  source,
  onExpired,
  footer,
  revisionPopover,
  onResolved,
}: {
  task: Task;
  draft?: { state: ReplyState; change(next: ReplyState): void };
  summaryShown?: boolean;
  actionsInDetail?: boolean;
  source?: ReactNode;
  onExpired?(): void;
  footer?: HTMLElement | null;
  revisionPopover?: boolean;
  onResolved(key: 'desktop.task.replySaved'): void;
}) {
  const [local, setLocal] = useState<ReplyState>({ feedback: '' });
  const { feedback, busy, attempt, error, resolved } = draft?.state ?? local;
  const change = draft?.change ?? setLocal;
  const submitting = useRef(false);
  const request = task.confirmation;
  const trigger = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(() => !summaryShown && !!feedback);
  const revising = expanded && !request?.inputPrompt;
  const needsAnswer = !!request?.inputPrompt && !feedback.trim();
  if (task.state !== 'awaiting_confirmation' || !request || resolved) return null;
  async function respond(decision: TaskConfirmationReply['decision']) {
    if (busy || submitting.current || !request) return;
    if ((request.inputPrompt || decision === 'revise') && !feedback.trim()) return;
    submitting.current = true;
    const reply = attempt ?? {
      confirmationId: request.confirmationId,
      expectedRevision: task.revision,
      decision,
      feedback: decision === 'revise' || request.inputPrompt ? feedback.trim() : '',
    };
    change({ feedback, attempt: reply, busy: true });
    try {
      await client.confirmTask(task.taskId, reply);
      change({ feedback: '', resolved: true });
      onResolved('desktop.task.replySaved');
    } catch (error) {
      if (
        onExpired &&
        error instanceof Error &&
        /^(conflict|not_found|invalid_transition)$/.test(error.message)
      ) {
        change({ feedback, resolved: true });
        onExpired();
      } else {
        change({ feedback, attempt: reply, error: {} });
      }
    } finally {
      submitting.current = false;
    }
  }
  function cancelRevision() {
    if (busy || attempt) return;
    change({ feedback: '' });
    setExpanded(false);
    if (!summaryShown) requestAnimationFrame(() => trigger.current?.focus());
  }
  const field = (
    <TextArea
      aria-label={request.inputPrompt || t('desktop.task.feedback')}
      placeholder={request.inputPrompt ? undefined : t('desktop.task.changeHint')}
      variant="secondary"
      fullWidth
      autoFocus={revising && !summaryShown}
      rows={2}
      maxLength={12000}
      required={!!request.inputPrompt || revising}
      value={feedback}
      disabled={busy || !!attempt}
      onChange={(event) => change({ feedback: event.target.value })}
    />
  );
  const label = t('desktop.task.requestChanges');
  const retry = attempt && error && (
    <button
      type="button"
      className="pill"
      disabled={busy}
      onClick={() => void respond(attempt.decision)}
    >
      {t('desktop.task.retryReply')}
    </button>
  );
  const editor = (
    <div
      className="task-revision-editor"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || summaryShown || attempt)
          return;
        event.preventDefault();
        event.stopPropagation();
        cancelRevision();
      }}
    >
      {field}
      <div className="detail-actions item-actions">
        {retry || (
          <>
            <button type="button" className="pill" disabled={busy} onClick={cancelRevision}>
              {t('desktop.action.cancel')}
            </button>
            <button
              type="button"
              className="pill primary"
              disabled={busy || !feedback.trim()}
              onClick={() => void respond('revise')}
            >
              {busy ? (
                <LoadingLabel>{t('desktop.task.submitting')}</LoadingLabel>
              ) : (
                t('desktop.task.sendChanges')
              )}
            </button>
          </>
        )}
      </div>
    </div>
  );
  const answer = request.inputPrompt && (
    <label className={footer ? 'review-field' : undefined}>
      {t('desktop.task.required', { field: String(request.inputPrompt) })}
      {field}
    </label>
  );
  const popover = summaryShown || revisionPopover;
  const actions =
    !popover && revising ? (
      editor
    ) : (
      <div className="detail-actions item-actions">
        {retry || (
          <>
            {popover && !request.inputPrompt ? (
              <Popover.Root open={revising} onOpenChange={setExpanded}>
                <Popover.Trigger asChild>
                  <button type="button" className="pill" disabled={busy}>
                    {label}
                  </button>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Content
                    className="task-revision-popover"
                    aria-label={label}
                    align="end"
                    sideOffset={6}
                    collisionPadding={12}
                    onClick={(event) => event.stopPropagation()}
                  >
                    {editor}
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            ) : (
              <button
                type="button"
                ref={trigger}
                className="pill"
                disabled={busy || needsAnswer}
                onClick={() => (request.inputPrompt ? void respond('revise') : setExpanded(true))}
              >
                {label}
              </button>
            )}
            <button
              type="button"
              className="pill primary"
              disabled={busy || needsAnswer || revising}
              onClick={() => void respond('approve')}
            >
              {busy && attempt?.decision === 'approve' ? (
                <LoadingLabel>{t('desktop.task.submitting')}</LoadingLabel>
              ) : (
                t('desktop.task.confirm')
              )}
            </button>
          </>
        )}
      </div>
    );
  return (
    <section className="task-confirmation" aria-label={t('desktop.task.awaiting')}>
      {!summaryShown && (
        <>
          <h3>{request.question}</h3>
          <MessageMarkdown text={request.context} />
        </>
      )}
      <h4>{t('desktop.task.proposal')}</h4>
      <MessageMarkdown text={request.recommendation} />
      <h4>{t('desktop.task.afterConfirm')}</h4>
      <MessageMarkdown text={request.nextAction} />
      {!footer && !actionsInDetail && answer}
      {!actionsInDetail && error && !error.dismissed && (
        <FeedbackToast
          event={error}
          tone="danger"
          onDismiss={() => attempt && change({ feedback, attempt, error: { dismissed: true } })}
        >
          {t('desktop.task.replyUnconfirmed')}
        </FeedbackToast>
      )}
      {source ? (
        <footer>
          {source}
          {!actionsInDetail && actions}
        </footer>
      ) : footer ? (
        createPortal(
          <>
            {answer}
            {actions}
          </>,
          footer,
        )
      ) : (
        actions
      )}
    </section>
  );
}
