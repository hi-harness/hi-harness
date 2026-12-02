import { t } from './locale.js';
import { LoadingLabel } from './loading.js';
import { useState } from 'react';
import type { Task, TaskTimeInput } from '@hh/contracts';
import type { GoalEditResult, TaskPatchInput } from '@hh/client-sdk';
import { UiSelect } from './ui-select.js';

export type TaskSaveResult = GoalEditResult<Task> | GoalEditResult<{ status: 'deleted' }>;
export interface TaskActions {
  create(input: {
    worker: Task['worker'];
    title: string;
    description: string;
    doneWhen: readonly string[];
    dependsOn: readonly string[];
    checkAt?: TaskTimeInput | null;
    dueAt?: TaskTimeInput | null;
  }): Promise<GoalEditResult<Task>>;
  update(task: Task, patch: TaskPatchInput): Promise<GoalEditResult<Task>>;
  remove(task: Task): Promise<GoalEditResult<{ status: 'deleted' }>>;
}
function taskTimeParts(iso: string | null): { date: string; time: string } {
  if (!iso) return { date: '', time: '' };
  const value = new Date(iso);
  const pad = (part: number) => String(part).padStart(2, '0');
  return {
    date: `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`,
    time: `${pad(value.getHours())}:${pad(value.getMinutes())}`,
  };
}
function failure(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (code === 'conflict') return t('desktop.task.changed');
  if (code === 'invalid_dependency') return t('desktop.task.dependencyCycle');
  return t('desktop.task.updateUnconfirmed');
}
export function TaskEditor({
  task,
  tasks,
  actions,
  onSaved,
  onCancel,
}: {
  task: Task | undefined;
  tasks: readonly Task[];
  actions: TaskActions;
  onSaved(result: TaskSaveResult): void;
  onCancel(): void;
}) {
  const [title, setTitle] = useState(task?.title ?? '');
  const [description, setDescription] = useState(task?.description ?? '');
  const [criteria, setCriteria] = useState('');
  const [state, setState] = useState(task?.state ?? 'open');
  const [worker, setWorker] = useState<Task['worker'] | ''>(task?.worker ?? '');
  const [dependsOn, setDependsOn] = useState<string[]>([...(task?.dependsOn ?? [])]);
  const [checkAt, setCheckAt] = useState(taskTimeParts(task?.checkAt ?? null));
  const [dueAt, setDueAt] = useState(taskTimeParts(task?.dueAt ?? null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  async function submit(remove = false) {
    if (busy || error || !worker) return;
    setBusy(true);
    try {
      const result =
        remove && task
          ? await actions.remove(task)
          : task
            ? await actions.update(task, {
                worker,
                title: title.trim(),
                description: description.trim(),
                state,
                dependsOn,
                checkAt: checkAt.date
                  ? {
                      date: checkAt.date,
                      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                      ...(checkAt.time ? { time: checkAt.time } : {}),
                    }
                  : null,
                dueAt: dueAt.date
                  ? {
                      date: dueAt.date,
                      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                      ...(dueAt.time ? { time: dueAt.time } : {}),
                    }
                  : null,
              })
            : await actions.create({
                worker,
                title: title.trim(),
                description: description.trim(),
                dependsOn,
                doneWhen: criteria
                  .split('\n')
                  .map((x) => x.trim())
                  .filter(Boolean),
                checkAt: checkAt.date
                  ? {
                      date: checkAt.date,
                      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                      ...(checkAt.time ? { time: checkAt.time } : {}),
                    }
                  : null,
                dueAt: dueAt.date
                  ? {
                      date: dueAt.date,
                      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                      ...(dueAt.time ? { time: dueAt.time } : {}),
                    }
                  : null,
              });
      onSaved(result);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="goal-task-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h4>{task ? t('desktop.task.edit') : t('desktop.task.add')}</h4>
      <label>
        {t('desktop.task.name')}
        <input autoFocus value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <UiSelect
        label={t('desktop.task.assignee')}
        placeholder={t('desktop.task.chooseAssignee')}
        required
        value={worker}
        options={[
          { value: 'human', label: t('desktop.task.assigneeHuman') },
          { value: 'agent', label: t('desktop.task.assigneeAgent') },
        ]}
        disabled={busy}
        onChange={(value) => setWorker(value as Task['worker'])}
      />
      <label>
        {t('desktop.task.description')}
        <textarea
          rows={3}
          value={description}
          disabled={busy}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      <label>
        {t('desktop.task.reminderOptional')}
        <span className="goal-task-time">
          <input
            type="date"
            value={checkAt.date}
            disabled={busy}
            onChange={(e) => setCheckAt({ ...checkAt, date: e.target.value })}
          />
          <input
            type="time"
            value={checkAt.time}
            disabled={busy}
            onChange={(e) => setCheckAt({ ...checkAt, time: e.target.value })}
          />
        </span>
      </label>
      <label>
        {t('desktop.task.dueOptional')}
        <span className="goal-task-time">
          <input
            type="date"
            value={dueAt.date}
            disabled={busy}
            onChange={(e) => setDueAt({ ...dueAt, date: e.target.value })}
          />
          <input
            type="time"
            value={dueAt.time}
            disabled={busy}
            onChange={(e) => setDueAt({ ...dueAt, time: e.target.value })}
          />
        </span>
      </label>
      {!task && (
        <label>
          {t('desktop.task.criteriaOptional')}
          <textarea
            rows={3}
            value={criteria}
            disabled={busy}
            onChange={(e) => setCriteria(e.target.value)}
          />
        </label>
      )}
      {task && (
        <label>
          {t('desktop.task.status')}
          <select
            value={state}
            disabled={busy || task.state === 'awaiting_confirmation'}
            onChange={(e) => setState(e.target.value as Task['state'])}
          >
            {task.state === 'awaiting_confirmation' && (
              <option value="awaiting_confirmation">{t('desktop.task.confirmUsingPanel')}</option>
            )}
            {task.state === 'in_progress' ? (
              <option value="in_progress">{t('desktop.task.todo')}</option>
            ) : (
              <option value="open">{t('desktop.task.todo')}</option>
            )}
            <option value="done">{t('desktop.task.completed')}</option>
            <option value="closed">{t('desktop.task.closed')}</option>
          </select>
        </label>
      )}
      <fieldset disabled={busy}>
        <legend>{t('desktop.task.dependencies')}</legend>
        {dependsOn
          .filter((id) => !tasks.some((candidate) => candidate.taskId === id))
          .map((id) => (
            <label className="goal-task-dependency-choice" key={id}>
              <input
                type="checkbox"
                checked
                onChange={() => setDependsOn((current) => current.filter((value) => value !== id))}
              />
              {id}
            </label>
          ))}
        {tasks
          .filter((t) => t.taskId !== task?.taskId)
          .map((t) => (
            <label className="goal-task-dependency-choice" key={t.taskId}>
              <input
                type="checkbox"
                checked={dependsOn.includes(t.taskId)}
                onChange={(e) =>
                  setDependsOn(
                    e.target.checked
                      ? [...dependsOn, t.taskId]
                      : dependsOn.filter((id) => id !== t.taskId),
                  )
                }
              />
              {t.title}
            </label>
          ))}
      </fieldset>
      {error && (
        <p role="alert" className="goal-rule-error">
          {error}
        </p>
      )}
      {deleting && <p className="goal-rule-error">{t('desktop.task.deletionEffect')}</p>}
      <div className="goal-rule-actions">
        {task && (
          <button
            type="button"
            className="pill goal-rule-delete"
            disabled={busy || !!error}
            onClick={() => (deleting ? void submit(true) : setDeleting(true))}
          >
            {deleting ? t('desktop.task.confirmDelete') : t('desktop.task.delete')}
          </button>
        )}
        <button type="button" className="pill" disabled={busy} onClick={onCancel}>
          {t('desktop.action.cancel')}
        </button>
        <button
          type="submit"
          className="pill primary"
          disabled={busy || !!error || !worker || !title.trim() || !description.trim()}
        >
          {busy ? (
            <LoadingLabel>{t('desktop.action.processing')}</LoadingLabel>
          ) : (
            t('desktop.action.save')
          )}
        </button>
      </div>
    </form>
  );
}

/** Each criteria edit uses the existing one-operation, revision-bound list contract. */
export function TaskConditions({
  task,
  actions,
  onSaved,
}: {
  task: Task;
  actions: TaskActions;
  onSaved(result: TaskSaveResult): void;
}) {
  const [edit, setEdit] = useState<{ number: number; text: string; task: Task }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  async function submit(remove = false) {
    if (!edit || busy || error) return;
    setBusy(true);
    try {
      const doneWhen = remove
        ? { remove: [edit.number] }
        : edit.number === 0
          ? { append: [edit.text.trim()] }
          : { replace: [{ number: edit.number, text: edit.text.trim() }] };
      onSaved(await actions.update(edit.task, { doneWhen }));
      setEdit(undefined);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {task.doneWhen.length ? (
        <ul>
          {task.doneWhen.map((text, i) => (
            <li key={i}>
              <button
                type="button"
                className="goal-criterion"
                disabled={!!edit}
                onClick={() => {
                  setEdit({ number: i + 1, text, task });
                  setError('');
                  setConfirmDelete(false);
                }}
              >
                {text}
                <span>{t('desktop.action.edit')}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p>{t('desktop.task.unset')}</p>
      )}
      {!edit && (
        <button
          type="button"
          className="account-link"
          onClick={() => {
            setEdit({ number: 0, text: '', task });
            setError('');
            setConfirmDelete(false);
          }}
        >
          {t('desktop.task.addCriterion')}
        </button>
      )}
      {edit && (
        <form
          className="goal-task-editor"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label>
            {t('desktop.task.criteria')}
            <textarea
              autoFocus
              rows={2}
              value={edit.text}
              disabled={busy}
              onChange={(e) => setEdit({ ...edit, text: e.target.value })}
            />
          </label>
          {error && (
            <p role="alert" className="goal-rule-error">
              {error}
            </p>
          )}
          <div className="goal-rule-actions">
            {!!edit.number && (
              <button
                type="button"
                className="pill goal-rule-delete"
                disabled={busy || !!error}
                onClick={() => (confirmDelete ? void submit(true) : setConfirmDelete(true))}
              >
                {confirmDelete ? t('desktop.task.confirmDeletion') : t('desktop.action.delete')}
              </button>
            )}
            <button
              type="button"
              className="pill"
              disabled={busy}
              onClick={() => setEdit(undefined)}
            >
              {t('desktop.action.cancel')}
            </button>
            <button
              type="submit"
              className="pill primary"
              disabled={busy || !!error || !edit.text.trim()}
            >
              {t('desktop.action.save')}
            </button>
          </div>
        </form>
      )}
    </>
  );
}
