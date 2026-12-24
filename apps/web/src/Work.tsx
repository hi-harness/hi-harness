import { useState } from 'react';
import { Feedback, useRead } from './Read';
import type { Conversation, Runtime, TaskItem } from './runtime';
import { GoalTaskRow, Icon, useCopy, useLocale } from './ui/index';

type WorkProps = {
  api: Runtime;
  version: number;
  list: Conversation[];
  open: (id: string) => void;
};

export function Work({ api, version, list, open }: WorkProps) {
  const t = useCopy();
  const [tab, setTab] = useState<'goals' | 'tasks' | 'progress'>('goals');
  const result = useRead(api.work, version);
  const [goals, tasks, pending] = result.data ?? [[], [], []];
  const chatFor = (goalId: string) => list.find((c) => c.goalId === goalId)?.conversationId;
  const tabs = [
    ['goals', t('目标', 'Goals')],
    ['tasks', t('待办', 'Tasks')],
    ['progress', t('进展', 'Progress')],
  ] as const;

  function taskRow(item: TaskItem) {
    const conversation = item.conversationId ?? (item.goalId && chatFor(item.goalId));
    return (
      <li key={item.taskId}>
        <GoalTaskRow
          title={item.title}
          status={item.state}
          owner={item.worker === 'human' ? t('我', 'Me') : t('助手', 'Assistant')}
          onPress={conversation ? () => open(conversation) : undefined}
        />
        {item.state === 'awaiting_confirmation' && item.confirmation && (
          <TaskReply
            key={item.confirmation.confirmationId + ':' + item.revision}
            task={item}
            request={item.confirmation}
            api={api}
            refresh={result.retry}
          />
        )}
      </li>
    );
  }
  return (
    <div className="work">
      <div className="work-tabs" role="group" aria-label={t('工作视图', 'Work views')}>
        {tabs.map(([key, label]) => (
          <button key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>
            {label}
            {key === 'tasks' && pending.length > 0 && (
              <span aria-label={t(`${pending.length} 项待确认`, `${pending.length} pending`)}>
                {pending.length}
              </span>
            )}
          </button>
        ))}
      </div>
      {tab === 'progress' ? (
        <Progress api={api} version={version} open={open} />
      ) : (
        <>
          <Feedback {...result} loading={!result.data} />
          {tab === 'goals' ? (
            <>
              {result.data && !goals.length && <p>{t('暂无目标', 'No goals yet')}</p>}
              <ul className="work-list">
                {goals.map((goal) => {
                  const conversation = chatFor(goal.goalId);
                  return (
                    <li key={goal.goalId}>
                      <GoalTaskRow
                        title={goal.title}
                        status={goal.state}
                        onPress={conversation ? () => open(conversation) : undefined}
                      />
                      {goal.description && <p className="goal-description">{goal.description}</p>}
                    </li>
                  );
                })}
              </ul>
            </>
          ) : (
            <>
              {!!pending.length && (
                <section>
                  <h2>{t('待确认', 'Needs your input')}</h2>
                  <ul className="work-list">{pending.map(taskRow)}</ul>
                </section>
              )}
              {!!tasks.length && (
                <section>
                  {!!pending.length && <h2>{t('其他待办', 'Other tasks')}</h2>}
                  <ul className="work-list">{tasks.map(taskRow)}</ul>
                </section>
              )}
              {result.data && !pending.length && !tasks.length && (
                <p>{t('暂无待办', 'No tasks yet')}</p>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

function Progress({ api, version, open }: Omit<WorkProps, 'list'>) {
  const t = useCopy(),
    locale = useLocale();
  const result = useRead(api.progress, version);
  return (
    <>
      <Feedback {...result} loading={!result.data} />
      {!result.data?.length && result.data && <p>{t('暂无进展', 'No updates yet')}</p>}
      <ol className="progress-list">
        {result.data?.map((update) => (
          <li key={update.updateId}>
            <div className="row">
              <small>{update.goalTitle}</small>
              <time dateTime={update.publishedAt}>
                {new Date(update.publishedAt).toLocaleDateString(locale)}
              </time>
            </div>
            <h2>{update.title}</h2>
            <p>{update.content}</p>
            {update.conversationId && (
              <button onClick={() => open(update.conversationId)}>
                <Icon name="chat" size={16} />
                {t('打开目标对话', 'Open goal chat')}
              </button>
            )}
          </li>
        ))}
      </ol>
    </>
  );
}

function TaskReply({
  api,
  task,
  request,
  refresh,
}: {
  api: Runtime;
  task: TaskItem;
  request: NonNullable<TaskItem['confirmation']>;
  refresh: () => void;
}) {
  const t = useCopy();
  const [feedback, setFeedback] = useState('');
  const [status, setStatus] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [error, setError] = useState('');
  async function respond(decision: 'approve' | 'revise') {
    if (status !== 'idle' || (!feedback.trim() && (decision === 'revise' || request.inputPrompt)))
      return;
    setStatus('sending');
    setError('');
    try {
      await api.confirmTask(task.taskId, {
        confirmationId: request.confirmationId,
        expectedRevision: task.revision,
        feedback: feedback.trim(),
        decision,
      });
      setStatus('sent');
      refresh();
    } catch (e) {
      setError((e as Error).message);
      setStatus('idle');
    }
  }
  return (
    <fieldset className="reply" disabled={status !== 'idle'}>
      <legend>{request.question}</legend>
      <dl>
        <dt>{t('背景', 'Context')}</dt>
        <dd>{request.context}</dd>
        <dt>{t('建议', 'Recommendation')}</dt>
        <dd>{request.recommendation}</dd>
        <dt>{t('下一步', 'Next step')}</dt>
        <dd>{request.nextAction}</dd>
      </dl>
      <label>
        {request.inputPrompt ||
          t('反馈（要求调整时必填）', 'Feedback (required to request changes)')}
        <textarea
          maxLength={12000}
          required={!!request.inputPrompt}
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      {status === 'sent' && <p role="status">{t('已提交答复', 'Response sent')}</p>}
      <div className="actions">
        <button disabled={!feedback.trim()} onClick={() => void respond('revise')}>
          {t('要求调整', 'Request changes')}
        </button>
        <button
          className="primary"
          disabled={!!request.inputPrompt && !feedback.trim()}
          onClick={() => void respond('approve')}
        >
          {t('确认同意', 'Approve')}
        </button>
      </div>
    </fieldset>
  );
}
