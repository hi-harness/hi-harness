import type { GoalListVersions } from './goal-versions.js';
import { createHash, randomUUID } from 'node:crypto';
import { editStringList } from './list-edit.js';
import { transaction } from '@hh/sqlite-replication';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { Goal, GoalSession } from '@hh/contracts';
import type { CreateStoredGoalInput, GoalStorageScope, GoalRecord, GoalStore } from '@hh/storage';

import { scopeValues } from './scope.js';
const goalSelect = `SELECT g.*, s.goal_session_id FROM goals g
  JOIN goal_sessions s ON s.goal_id = g.goal_id`;
type Row = Record<string, SQLOutputValue>;
const allowedTransitions: Record<Goal['state'], readonly Goal['state'][]> = {
  active: ['paused', 'achieved', 'cancelled'],
  paused: ['active', 'cancelled'],
  achieved: [],
  cancelled: [],
};

function goalFromRow(row: Row): GoalRecord {
  return {
    scope: {
      tenantId: String(row['tenant_id']),
      accountId: String(row['account_id']),
      agentId: String(row['agent_id']),
    },
    goalId: String(row['goal_id']),
    goalSessionId: String(row['goal_session_id']),
    ownerPrincipalId: String(row['owner_principal_id']),
    homeConversationId: String(row['home_conversation_id']),
    title: String(row['title']),
    description: String(row['description']),
    kind: row['kind'] as GoalRecord['kind'],
    domain: row['domain'] as string | null,
    doneWhen: JSON.parse(String(row['done_when'])),
    rules: JSON.parse(String(row['rules_json'])),
    state: row['state'] as GoalRecord['state'],
    revision: Number(row['revision']),
    generation: Number(row['generation']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

export function createGoalStore(database: DatabaseSync, versions: GoalListVersions): GoalStore {
  const find = database.prepare(`${goalSelect}
    WHERE g.tenant_id = ? AND g.account_id = ? AND g.agent_id = ? AND g.goal_id = ?`);
  const findBySession = database.prepare(`${goalSelect}
    WHERE g.tenant_id = ? AND g.account_id = ? AND g.agent_id = ? AND s.goal_session_id = ?`);
  const insert = database.prepare(`INSERT INTO goals (
    goal_id, tenant_id, account_id, agent_id, owner_principal_id, title, description, kind,
    home_conversation_id, done_when, rules_json, state,
    revision, generation, created_at, updated_at, domain
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, 1, ?, ?, ?)`);
  const insertSession = database.prepare(`INSERT INTO goal_sessions (
    goal_id, goal_session_id, plan_version, checkpoint_version, pending_event_ids, state
  ) VALUES (?, ?, 0, 0, '[]', 'idle')`);
  const update = database.prepare(`UPDATE goals SET title = ?, description = ?,
    done_when = ?, rules_json = ?, state = ?, revision = revision + 1,
    generation = generation + ?, updated_at = ?, domain = ?
    WHERE tenant_id = ? AND account_id = ? AND agent_id = ? AND goal_id = ? AND revision = ?`);

  const hasGoal = database.prepare(
    'SELECT 1 FROM goals WHERE tenant_id = ? AND account_id = ? AND agent_id = ? LIMIT 1',
  );
  function operationGoalId(scope: GoalStorageScope, owner: string, operationId: string) {
    return createHash('sha256')
      .update(JSON.stringify([scopeValues(scope), owner, operationId]))
      .digest('hex');
  }
  function insertGoal(scope: GoalStorageScope, input: CreateStoredGoalInput, goalId: string) {
    const goalSessionId = randomUUID();
    const now = new Date().toISOString();
    insert.run(
      goalId,
      ...scopeValues(scope),
      input.ownerPrincipalId,
      input.title,
      input.description,
      input.kind,
      input.homeConversationId,
      JSON.stringify(input.doneWhen ?? []),
      JSON.stringify(input.rules ?? []),
      now,
      now,
      input.domain ?? null,
    );
    // Store a stable coordination identity. A runnable Runtime session may not exist yet.
    insertSession.run(goalId, goalSessionId);
    versions.changed(scope, input.ownerPrincipalId, 'goalsVersion');
    return goalFromRow(find.get(...scopeValues(scope), goalId)!);
  }
  function createGoal(scope: GoalStorageScope, input: CreateStoredGoalInput) {
    const goalId = input.operationId
      ? operationGoalId(scope, input.ownerPrincipalId, input.operationId)
      : randomUUID();
    const previous = find.get(...scopeValues(scope), goalId);
    return previous ? goalFromRow(previous) : insertGoal(scope, input, goalId);
  }
  const countVisible = database.prepare(`SELECT COUNT(*) AS total FROM goals
    WHERE tenant_id = ? AND account_id = ? AND agent_id = ? AND owner_principal_id = ?`);
  return {
    versions: (scope, principal) => versions.read(scope, principal),
    async create(scope, input) {
      return transaction(database, () => createGoal(scope, input));
    },
    async createWithCount(scope, input) {
      return transaction(database, () => {
        const goal = createGoal(scope, input);
        const row = countVisible.get(...scopeValues(scope), input.ownerPrincipalId)!;
        return { goal, goalCount: Number(row['total']) };
      });
    },
    async createFirst(scope, input) {
      return transaction(database, () => {
        const goalId = operationGoalId(scope, input.ownerPrincipalId, input.operationId);
        const previous = find.get(...scopeValues(scope), goalId);
        if (previous) return goalFromRow(previous);
        return hasGoal.get(...scopeValues(scope)) ? null : insertGoal(scope, input, goalId);
      });
    },
    async getByOperation(scope, owner, operationId) {
      const row = find.get(...scopeValues(scope), operationGoalId(scope, owner, operationId));
      return row ? goalFromRow(row) : null;
    },
    async get(scope, goalId) {
      const row = find.get(...scopeValues(scope), goalId);
      return row ? goalFromRow(row) : null;
    },
    async getBySession(scope, goalSessionId) {
      const row = findBySession.get(...scopeValues(scope), goalSessionId);
      return row ? goalFromRow(row) : null;
    },
    async list(scope, query) {
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
        throw new RangeError('Goal list limit must be an integer between 1 and 100');
      }
      const states = query.filter?.states ?? 'all';
      if (states !== 'all' && states.length === 0)
        throw new Error('State filter must not be empty');
      const rows = database
        .prepare(
          `${goalSelect}
        WHERE g.tenant_id = ? AND g.account_id = ? AND g.agent_id = ? AND g.goal_id > ?
          ${query.visibleToPrincipal === undefined ? '' : 'AND g.owner_principal_id = ?'}
          AND (? IS NULL OR g.state IN (SELECT value FROM json_each(?)))
        ORDER BY g.goal_id LIMIT ?`,
        )
        .all(
          ...scopeValues(scope),
          query.cursor ?? '',
          ...(query.visibleToPrincipal === undefined ? [] : [query.visibleToPrincipal]),
          states === 'all' ? null : JSON.stringify(states),
          states === 'all' ? null : JSON.stringify(states),
          query.limit + 1,
        );
      const items = rows.slice(0, query.limit).map(goalFromRow);
      return rows.length > query.limit
        ? { items, nextCursor: items[items.length - 1]!.goalId }
        : { items };
    },
    async update(scope, input) {
      return transaction(database, () => {
        const row = find.get(...scopeValues(scope), input.goalId);
        if (!row) return { status: 'not_found' } as const;
        const current = goalFromRow(row);
        if (current.revision !== input.expectedRevision) return { status: 'conflict' } as const;
        const patch = input.patch;
        if (!Object.keys(patch).length) throw new Error('Goal patch must not be empty');
        const title = patch.title ?? current.title;
        const description = patch.description ?? current.description;
        const doneWhen = patch.doneWhen
          ? editStringList(current.doneWhen, patch.doneWhen)
          : current.doneWhen;
        const ruleList = patch.rules ? editStringList(current.rules, patch.rules) : current.rules;
        if (!doneWhen || !ruleList) return { status: 'invalid_item_number' } as const;
        const criteria = JSON.stringify(doneWhen);
        const rules = JSON.stringify(ruleList);
        const domain = patch.domain === undefined ? current.domain : patch.domain;
        const state = patch.state ?? current.state;
        if (state !== current.state && !allowedTransitions[current.state].includes(state))
          return { status: 'invalid_transition' } as const;
        const semanticChange =
          current.domain !== domain ||
          current.description !== description ||
          JSON.stringify(current.doneWhen) !== criteria ||
          JSON.stringify(current.rules) !== rules;
        if (!semanticChange && title === current.title && state === current.state)
          return { status: 'updated', goal: current } as const;
        const result = update.run(
          title,
          description,
          criteria,
          rules,
          state,
          semanticChange ? 1 : 0,
          new Date().toISOString(),
          domain,
          ...scopeValues(scope),
          input.goalId,
          input.expectedRevision,
        );
        if (result.changes === 0) return { status: 'conflict' } as const;
        versions.changed(scope, current.ownerPrincipalId, 'goalsVersion');
        return {
          status: 'updated',
          goal: goalFromRow(find.get(...scopeValues(scope), input.goalId)!),
        } as const;
      });
    },
    async getSession(scope, goalId) {
      const row = database
        .prepare(
          `SELECT s.* FROM goal_sessions s
        JOIN goals g ON g.goal_id = s.goal_id
        WHERE g.tenant_id = ? AND g.account_id = ? AND g.agent_id = ? AND g.goal_id = ?`,
        )
        .get(...scopeValues(scope), goalId);
      if (!row) return null;
      return {
        goalSessionId: String(row['goal_session_id']),
        goalId: String(row['goal_id']),
        planVersion: Number(row['plan_version']),
        checkpointVersion: Number(row['checkpoint_version']),
        ...(row['current_round_id'] === null
          ? {}
          : { currentRoundId: String(row['current_round_id']) }),
        pendingEventIds: JSON.parse(String(row['pending_event_ids'])),
        state: row['state'] as GoalSession['state'],
      };
    },
  };
}
