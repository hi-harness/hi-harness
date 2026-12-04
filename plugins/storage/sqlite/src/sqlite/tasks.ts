import type { GoalListVersions } from './goal-versions.js';
import { scopeValues } from './scope.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import {
  type DataScope,
  ApplicationError,
  type Task,
  type TaskConfirmationReceipt,
} from '@hh/contracts';
import type { ListStoredTasksQuery, TaskStore, TaskTiming } from '@hh/storage';
import { editStringList } from './list-edit.js';
import { transaction } from '@hh/sqlite-replication';

function fromRow(row: Record<string, SQLOutputValue>): Task {
  return {
    taskId: String(row['task_id']),
    goalId: row['goal_id'] === null ? null : String(row['goal_id']),
    conversationId: row['conversation_id'] === null ? null : String(row['conversation_id']),
    worker: row['worker'] as Task['worker'],
    title: String(row['title']),
    description: String(row['description']),
    doneWhen: JSON.parse(String(row['done_when'])),
    dependsOn: JSON.parse(String(row['depends_on'])),
    blockedBy: JSON.parse(String(row['blocked_by'])),
    checkAt: row['check_at'] === null ? null : String(row['check_at']),
    dueAt: row['due_at'] === null ? null : String(row['due_at']),
    state: row['state'] as Task['state'],
    confirmation: row['confirmation'] ? JSON.parse(String(row['confirmation'])) : null,
    revision: Number(row['revision']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

// Chat-owned tasks share scope visibility; Goal-owned tasks follow their Goal's principal.
const visibleTasks = `(t.goal_id IS NULL OR EXISTS (SELECT 1 FROM goals g WHERE g.goal_id=t.goal_id
  AND g.tenant_id=t.tenant_id AND g.account_id=t.account_id AND g.agent_id=t.agent_id AND g.owner_principal_id=?))`;

export function createTaskStore(database: DatabaseSync, versions: GoalListVersions): TaskStore {
  // Compute blockedBy on read from unfinished dependencies. A standalone task has none.
  const blockedBy = `(SELECT json_group_array(d.value) FROM json_each(t.depends_on) d
      JOIN tasks p ON p.task_id = d.value WHERE p.state <> 'done')`;
  const select = `SELECT t.*, ${blockedBy} AS blocked_by FROM tasks t
    WHERE t.tenant_id = ? AND t.account_id = ? AND t.agent_id = ?`;
  const find = database.prepare(`${select} AND t.task_id = ?`);
  const findGoal = database.prepare(
    `SELECT goal_id FROM goals WHERE tenant_id = ? AND account_id = ? AND agent_id = ? AND goal_id = ?`,
  );
  const countInGoal = database.prepare(
    `SELECT COUNT(*) AS count FROM tasks
    WHERE goal_id = ? AND task_id IN (SELECT value FROM json_each(?))`,
  );
  // Walk depends_on from each new dependency to detect a cycle back to the task.
  const reaches = database.prepare(`WITH RECURSIVE reach(id) AS (
      SELECT value FROM json_each(?)
      UNION
      SELECT d.value FROM reach JOIN tasks t ON t.task_id = reach.id, json_each(t.depends_on) d
    ) SELECT 1 FROM reach WHERE id = ? LIMIT 1`);

  function validDependencies(goalId: string, taskId: string | null, dependsOn: readonly string[]) {
    if (new Set(dependsOn).size !== dependsOn.length) return false;
    if (taskId !== null && dependsOn.includes(taskId)) return false;
    const json = JSON.stringify(dependsOn);
    if (Number(countInGoal.get(goalId, json)!['count']) !== dependsOn.length) return false;
    return taskId === null || reaches.get(json, taskId) === undefined;
  }

  const owner = database.prepare('SELECT owner_principal_id FROM goals WHERE goal_id=?');
  function changed(scope: DataScope, goalId: string | null, callingPrincipal?: string) {
    versions.taskChanged(
      scope,
      goalId,
      () => callingPrincipal ?? String(owner.get(goalId!)!['owner_principal_id']),
    );
  }

  return {
    async respondConfirmation(scope, input) {
      return transaction(database, () => {
        const prior = database
          .prepare(
            `SELECT receipt FROM task_confirmation_responses
          WHERE tenant_id=? AND account_id=? AND agent_id=? AND confirmation_id=? AND principal_id=?`,
          )
          .get(...scopeValues(scope), input.confirmationId, input.principalId);
        if (prior) {
          const receipt = JSON.parse(String(prior['receipt'])) as TaskConfirmationReceipt;
          return receipt.taskId === input.taskId &&
            receipt.decision === input.decision &&
            receipt.feedback === input.feedback
            ? ({ status: 'saved', receipt } as const)
            : ({ status: 'conflict' } as const);
        }
        const row = find.get(...scopeValues(scope), input.taskId);
        if (!row) return { status: 'not_found' } as const;
        const task = fromRow(row);
        if (
          task.revision !== input.expectedRevision ||
          task.confirmation?.confirmationId !== input.confirmationId
        )
          return { status: 'conflict' } as const;
        if (task.state !== 'awaiting_confirmation')
          return { status: 'invalid_transition' } as const;
        if (task.confirmation.inputPrompt && !input.feedback.trim())
          return { status: 'invalid_input' } as const;
        const receipt: TaskConfirmationReceipt = {
          confirmationId: input.confirmationId,
          taskId: task.taskId,
          taskTitle: task.title,
          goalId: task.goalId,
          conversationId: task.conversationId,
          principalId: input.principalId,
          request: task.confirmation,
          decision: input.decision,
          feedback: input.feedback,
          respondedAt: new Date().toISOString(),
          delivery: 'pending',
        };
        database
          .prepare(
            `INSERT INTO task_confirmation_responses
          (confirmation_id,task_id,tenant_id,account_id,agent_id,principal_id,receipt) VALUES (?,?,?,?,?,?,?)`,
          )
          .run(
            input.confirmationId,
            task.taskId,
            ...scopeValues(scope),
            input.principalId,
            JSON.stringify(receipt),
          );
        database
          .prepare(
            `UPDATE tasks SET state='in_progress', confirmation=NULL, revision=revision+1,updated_at=? WHERE task_id=?`,
          )
          .run(receipt.respondedAt, task.taskId);
        changed(scope, task.goalId, input.principalId);
        return { status: 'saved', receipt } as const;
      });
    },
    async pendingConfirmations(scope, principalId) {
      return database
        .prepare(
          `SELECT receipt FROM task_confirmation_responses WHERE tenant_id=? AND account_id=? AND agent_id=? AND principal_id=? AND delivered=0 ORDER BY rowid`,
        )
        .all(...scopeValues(scope), principalId)
        .map((r) => JSON.parse(String(r['receipt'])) as TaskConfirmationReceipt);
    },
    async markConfirmationDelivered(scope, id) {
      database
        .prepare(
          `UPDATE task_confirmation_responses SET delivered=1, receipt=json_set(receipt,'$.delivery','delivered')
        WHERE tenant_id=? AND account_id=? AND agent_id=? AND confirmation_id=?`,
        )
        .run(...scopeValues(scope), id);
    },
    async create(scope, input, callingPrincipal) {
      return transaction(database, () => {
        const goalId = 'goalId' in input.owner ? input.owner.goalId : null;
        const conversationId = 'conversationId' in input.owner ? input.owner.conversationId : null;
        if (goalId !== null && !findGoal.get(...scopeValues(scope), goalId))
          return { status: 'not_found' } as const;
        const dependsOn = input.dependsOn ?? [];
        // Dependencies are scoped to one Goal. Conversation tasks have no prerequisites.
        if (goalId === null ? dependsOn.length > 0 : !validDependencies(goalId, null, dependsOn))
          return { status: 'invalid_dependency' } as const;
        const taskId = randomUUID();
        const now = new Date().toISOString();
        database
          .prepare(
            `INSERT INTO tasks (task_id, tenant_id, account_id, agent_id, goal_id, conversation_id,
            worker, title, description, done_when, depends_on, check_at, due_at, state, revision,
            created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?)`,
          )
          .run(
            taskId,
            ...scopeValues(scope),
            goalId,
            conversationId,
            input.worker ?? 'agent',
            input.title,
            input.description,
            JSON.stringify(input.doneWhen ?? []),
            JSON.stringify(dependsOn),
            input.checkAt ?? null,
            input.dueAt ?? null,
            now,
            now,
          );
        changed(scope, goalId, callingPrincipal);
        return {
          status: 'created',
          task: fromRow(find.get(...scopeValues(scope), taskId)!),
        } as const;
      });
    },
    async get(scope, taskId) {
      const row = find.get(...scopeValues(scope), taskId);
      return row ? fromRow(row) : null;
    },
    async list(scope, goalId, query) {
      return listTasks(database, select, scopeValues(scope), { ...query, goalId });
    },
    async counts(scope, principalId, goalId) {
      return database
        .prepare(
          `SELECT t.worker,t.state,COUNT(*) AS count FROM tasks t
        WHERE t.tenant_id=? AND t.account_id=? AND t.agent_id=? AND ${visibleTasks}
        ${goalId === undefined ? '' : 'AND t.goal_id=?'} GROUP BY t.worker,t.state ORDER BY t.worker,t.state`,
        )
        .all(...scopeValues(scope), principalId, ...(goalId === undefined ? [] : [goalId]))
        .map((row) => ({
          worker: row['worker'] as Task['worker'],
          state: row['state'] as Task['state'],
          count: Number(row['count']),
        }));
    },
    async countOpen(scope, principalId, worker, owner) {
      const column = 'goalId' in owner ? 'goal_id' : 'conversation_id';
      const id = 'goalId' in owner ? owner.goalId : owner.conversationId;
      const common = `FROM tasks t WHERE t.tenant_id=? AND t.account_id=? AND t.agent_id=?
        AND t.worker=? AND t.state NOT IN ('done','closed')`;
      if (worker === 'agent') {
        const row = database
          .prepare(`SELECT COUNT(*) AS current ${common} AND t.${column}=?`)
          .get(...scopeValues(scope), worker, id)!;
        return { current: Number(row['current']), total: null };
      }
      const row = database
        .prepare(
          `SELECT COUNT(*) AS total, COUNT(CASE WHEN t.${column}=? THEN 1 END) AS current
        ${common} AND ${visibleTasks}`,
        )
        .get(id, ...scopeValues(scope), worker, principalId)!;
      return { current: Number(row['current']), total: Number(row['total']) };
    },
    async listAll(scope, query) {
      return listTasks(database, select, scopeValues(scope), query);
    },
    async dueGoals(scope, principalId, now, limit) {
      const firstTime =
        'min(coalesce(julianday(t.check_at), 1e99), coalesce(julianday(t.due_at), 1e99))';
      const rows = database
        .prepare(
          `SELECT g.goal_id,g.title,sum(t.worker='human') AS human,sum(t.worker='agent') AS agent
        FROM tasks t JOIN goals g ON g.goal_id=t.goal_id AND g.tenant_id=t.tenant_id AND g.account_id=t.account_id AND g.agent_id=t.agent_id
        WHERE t.tenant_id=? AND t.account_id=? AND t.agent_id=? AND g.owner_principal_id=? AND g.state='active'
        AND t.state IN ('open','in_progress') AND ${firstTime} <= julianday(?)
        GROUP BY g.goal_id ORDER BY min(${firstTime}),g.goal_id LIMIT ?`,
        )
        .all(...scopeValues(scope), principalId, now, limit);
      return rows.map((row) => ({
        goalId: String(row['goal_id']),
        title: String(row['title']),
        human: Number(row['human']),
        agent: Number(row['agent']),
      }));
    },
    async listTiming(scope, query) {
      const limit = query.limit ?? 200;
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 200 ||
        (query.cursor !== undefined && typeof query.cursor !== 'string')
      )
        throw new ApplicationError('invalid_request', 'Invalid timing page');
      const states =
        query.state === undefined ? [] : Array.isArray(query.state) ? query.state : [query.state];
      const rows = database
        .prepare(
          `SELECT task_id, goal_id, conversation_id, worker, title, check_at, due_at FROM tasks
          WHERE tenant_id = ? AND account_id = ? AND agent_id = ? AND task_id > ?
          ${states.length ? `AND state IN (${states.map(() => '?').join(',')})` : ''} ORDER BY task_id LIMIT ?`,
        )
        .all(...scopeValues(scope), query.cursor ?? '', ...states, limit + 1);
      const items = rows.slice(0, limit).map(
        (row): TaskTiming => ({
          taskId: String(row['task_id']),
          goalId: row['goal_id'] === null ? null : String(row['goal_id']),
          conversationId: row['conversation_id'] === null ? null : String(row['conversation_id']),
          worker: row['worker'] as Task['worker'],
          title: String(row['title']),
          checkAt: row['check_at'] === null ? null : String(row['check_at']),
          dueAt: row['due_at'] === null ? null : String(row['due_at']),
        }),
      );
      return { items, ...(rows.length > limit ? { nextCursor: items.at(-1)!.taskId } : {}) };
    },
    async update(scope, input, callingPrincipal) {
      return transaction(database, () => {
        const row = find.get(...scopeValues(scope), input.taskId);
        if (!row) return { status: 'not_found' } as const;
        const current = fromRow(row);
        if (current.revision !== input.expectedRevision) return { status: 'conflict' } as const;
        const patch = input.patch;
        if (!Object.keys(patch).length) throw new Error('Task patch must not be empty');
        const title = patch.title ?? current.title;
        const description = patch.description ?? current.description;
        const worker = patch.worker ?? current.worker;
        const state = patch.confirmation ? 'awaiting_confirmation' : (patch.state ?? current.state);
        if (
          (state === 'awaiting_confirmation' &&
            (worker !== 'agent' || !(patch.confirmation ?? current.confirmation))) ||
          (current.state === 'awaiting_confirmation' && state !== current.state) ||
          (patch.confirmation &&
            (current.state === 'done' ||
              current.state === 'closed' ||
              (patch.state && patch.state !== 'awaiting_confirmation')))
        )
          return { status: 'invalid_transition' } as const;
        // Editing decision-bearing task content invalidates the old confirmation identity.
        const changedDefinition =
          title !== current.title ||
          description !== current.description ||
          patch.doneWhen !== undefined ||
          patch.dependsOn !== undefined;
        const confirmation =
          patch.confirmation || (current.confirmation && changedDefinition)
            ? {
                ...(patch.confirmation ?? current.confirmation!),
                confirmationId: randomUUID(),
                createdAt: new Date().toISOString(),
              }
            : (current.confirmation ?? null);
        const doneWhenList = patch.doneWhen
          ? editStringList(current.doneWhen, patch.doneWhen)
          : current.doneWhen;
        if (!doneWhenList) return { status: 'invalid_item_number' } as const;
        const doneWhen = JSON.stringify(doneWhenList);
        const dependsOnList = patch.dependsOn ?? current.dependsOn;
        const dependsOn = JSON.stringify(dependsOnList);
        const checkAt = patch.checkAt !== undefined ? patch.checkAt : current.checkAt;
        const dueAt = patch.dueAt !== undefined ? patch.dueAt : current.dueAt;
        if (
          worker === current.worker &&
          title === current.title &&
          description === current.description &&
          state === current.state &&
          JSON.stringify(confirmation) === JSON.stringify(current.confirmation ?? null) &&
          checkAt === current.checkAt &&
          dueAt === current.dueAt &&
          doneWhen === JSON.stringify(current.doneWhen) &&
          dependsOn === JSON.stringify(current.dependsOn)
        ) {
          return { status: 'updated', task: current } as const;
        }
        // Dependencies are scoped to one Goal. Conversation tasks have no prerequisites.
        if (
          patch.dependsOn &&
          (current.goalId === null ||
            !validDependencies(current.goalId, current.taskId, patch.dependsOn))
        )
          return { status: 'invalid_dependency' } as const;
        database
          .prepare(
            `UPDATE tasks SET worker = ?, title = ?, description = ?, state = ?,
            done_when = ?, depends_on = ?, check_at = ?, due_at = ?, confirmation = ?,
            revision = revision + 1, updated_at = ? WHERE task_id = ?`,
          )
          .run(
            worker,
            title,
            description,
            state,
            doneWhen,
            dependsOn,
            checkAt,
            dueAt,
            confirmation ? JSON.stringify(confirmation) : null,
            new Date().toISOString(),
            input.taskId,
          );
        changed(scope, current.goalId, callingPrincipal);
        return {
          status: 'updated',
          task: fromRow(find.get(...scopeValues(scope), input.taskId)!),
        } as const;
      });
    },
    async delete(scope, input, callingPrincipal) {
      return transaction(database, () => {
        const row = find.get(...scopeValues(scope), input.taskId);
        if (!row) return { status: 'not_found' } as const;
        const current = fromRow(row);
        if (current.revision !== input.expectedRevision) return { status: 'conflict' } as const;
        if (current.state === 'awaiting_confirmation') return { status: 'conflict' } as const;
        const dependents =
          input.includeDependents && current.goalId
            ? database
                .prepare(
                  `SELECT task_id, depends_on FROM tasks WHERE goal_id=? AND EXISTS
              (SELECT 1 FROM json_each(tasks.depends_on) WHERE value=?)`,
                )
                .all(current.goalId, input.taskId)
                .map((row) => ({
                  taskId: String(row['task_id']),
                  dependsOn: JSON.parse(String(row['depends_on'])) as string[],
                }))
            : undefined;
        if (current.goalId !== null)
          database
            .prepare(
              `UPDATE tasks SET depends_on = (
                SELECT json_group_array(value) FROM json_each(tasks.depends_on) WHERE value <> ?
              ), revision = revision + 1, updated_at = ?
              WHERE goal_id = ? AND EXISTS (SELECT 1 FROM json_each(tasks.depends_on) WHERE value = ?)`,
            )
            .run(input.taskId, new Date().toISOString(), current.goalId, input.taskId);
        database.prepare('DELETE FROM tasks WHERE task_id = ?').run(input.taskId);
        changed(scope, current.goalId, callingPrincipal);
        return { status: 'deleted', ...(dependents && { dependents }) } as const;
      });
    },
  };
}

/** Order active tasks first, then human-driven tasks, then newest tasks. The cursor uses the same order. */
const boardOrder = `ORDER BY t.state IN ('done','closed'), t.worker <> 'human', t.created_at DESC, t.task_id DESC`;

function listTasks(
  database: DatabaseSync,
  select: string,
  scope: [string, string, string],
  query: ListStoredTasksQuery,
) {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100)
    throw new RangeError('Task list limit must be between 1 and 100');
  const where = ['1 = 1'];
  const params: (string | number)[] = [];
  if (query.visibleToPrincipal !== undefined) {
    where.push(visibleTasks);
    params.push(query.visibleToPrincipal);
  }
  if (query.goalId !== undefined) {
    where.push('t.goal_id = ?');
    params.push(query.goalId);
  }
  if (query.conversationOwnedOnly) where.push('t.conversation_id IS NOT NULL');
  if (query.conversationId !== undefined) {
    where.push('t.conversation_id = ?');
    params.push(query.conversationId);
  }
  if (query.unfinished) where.push("t.state NOT IN ('done','closed')");
  if (query.needsMe)
    where.push(
      "(t.state='awaiting_confirmation' OR (t.worker='human' AND t.state IN ('open','in_progress')))",
    );
  if (query.worker) {
    where.push('t.worker = ?');
    params.push(query.worker);
  }
  if (query.state) {
    where.push('t.state = ?');
    params.push(query.state);
  }
  const groupFilter = query.groupTotals
    ? { where: where.join(' AND '), params: [...params] }
    : undefined;
  if (query.cursor !== undefined) {
    const parts = query.cursor.split('\n');
    const [state, worker, createdAt, taskId] = parts;
    if (
      parts.length !== 4 ||
      (state !== 'open' &&
        state !== 'in_progress' &&
        state !== 'awaiting_confirmation' &&
        state !== 'done' &&
        state !== 'closed') ||
      (worker !== 'human' && worker !== 'agent') ||
      !createdAt ||
      !Number.isFinite(Date.parse(createdAt)) ||
      !taskId
    )
      throw new ApplicationError(
        'invalid_request',
        'Invalid task list cursor. Omit cursor for the first page; otherwise use the returned nextCursor unchanged.',
      );
    // Rows strictly after the cursor in boardOrder: done and worker sort ascending, time and id descending.
    const done = `(t.state IN ('done','closed'))`;
    const machine = `(t.worker <> 'human')`;
    where.push(`(${done} > ? OR (${done} = ? AND (${machine} > ? OR (${machine} = ? AND
      (t.created_at < ? OR (t.created_at = ? AND t.task_id < ?))))))`);
    const d = state === 'done' || state === 'closed' ? 1 : 0;
    const m = worker === 'human' ? 0 : 1;
    params.push(d, d, m, m, createdAt, createdAt, taskId);
  }
  const rows = database
    .prepare(`${select} AND ${where.join(' AND ')} ${boardOrder} LIMIT ?`)
    .all(...scope, ...params, query.limit + 1);
  const items: (Task & { groupCount?: number })[] = rows.slice(0, query.limit).map(fromRow);
  if (groupFilter && items.length) {
    // Count owners on the current page. Group tasks owned by conversations together.
    const owners = [...new Set(items.map((task) => task.goalId))];
    const counts = database
      .prepare(
        `SELECT t.goal_id,COUNT(*) AS n FROM tasks t
      WHERE t.tenant_id=? AND t.account_id=? AND t.agent_id=? AND ${groupFilter.where}
      AND (t.goal_id IN (SELECT value FROM json_each(?)) OR (t.goal_id IS NULL AND ?=1))
      GROUP BY t.goal_id`,
      )
      .all(...scope, ...groupFilter.params, JSON.stringify(owners), Number(owners.includes(null)));
    const totals = new Map(counts.map((row) => [row['goal_id'], Number(row['n'])]));
    for (const task of items) task.groupCount = totals.get(task.goalId)!;
  }
  const last = items[items.length - 1];
  return rows.length > query.limit && last
    ? { items, nextCursor: [last.state, last.worker, last.createdAt, last.taskId].join('\n') }
    : { items };
}
