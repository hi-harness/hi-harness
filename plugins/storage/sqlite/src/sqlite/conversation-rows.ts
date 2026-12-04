import type { RecordTable } from './record-table.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { ApplicationError } from '@hh/contracts';
import type { ConversationRowQuery } from '@hh/storage';

const owner = 'tenant=? AND account=? AND agent=?';
const conversation = "json_extract(value,'$.conversationId')";
const seq = "json_extract(value,'$.seq')";
const messageId = "json_extract(value,'$.messageId')";
const created = "json_extract(value,'$.createdAt')";
// Release-era timestamps can be opaque strings (including SQLite's special 'now').
const storedTime = (field: string) =>
  `CASE WHEN ${field} GLOB '[0-9]*' THEN julianday(${field}) END`;
const human = "json_extract(value,'$.role')='user' AND json_extract(value,'$.origin') IS NULL";
const decision = `(json_extract(value,'$.role')<>'system' OR json_extract(value,'$.sourceRef') GLOB 'goal:*'
  OR json_extract(value,'$.sourceRef') GLOB 'speak:*')`;
const workConversation = "json_extract(value,'$.view.conversationId')";
const workMessage = "json_extract(value,'$.view.messageId')";
const workRun = "json_extract(value,'$.view.runId')";
const unfinished = "json_extract(value,'$.phase')<>'settled'";
const nonterminal = "json_extract(value,'$.view.state') NOT IN ('succeeded','failed','cancelled')";

export function conversationRows(
  db: DatabaseSync,
  scope: readonly string[],
  query: ConversationRowQuery,
  table: RecordTable = 'records',
) {
  const collection = {
    views: 'conversation-views',
    messages: 'conversation-messages',
    work: 'conversation-work',
    deliveries: 'conversation-deliveries',
    runs: 'conversation-run-index',
    changes: 'conversation-changes',
  }[query.kind];
  const clauses = [owner, `collection='${collection}'`];
  const args: SQLInputValue[] = [...scope];
  let order = 'rowid';
  let index: string | undefined;
  let byRowid = false;
  let latest = 'latest' in query && query.latest === true;
  let limit = 'limit' in query ? query.limit : undefined;
  const add = (predicate: string, ...values: SQLInputValue[]) => {
    clauses.push(predicate);
    args.push(...values);
  };

  switch (query.kind) {
    case 'views':
      if (query.main) {
        add("coalesce(json_extract(value,'$.purpose'),'main') NOT IN ('goal','history')");
      }
      if (query.goalId !== undefined) {
        add("json_extract(value,'$.goalId')=?", query.goalId);
      }
      if (query.history) {
        add(
          "json_extract(value,'$.purpose')='history' AND json_extract(value,'$.historySession.profileId')=? AND json_extract(value,'$.historySession.nativeSessionId')=?",
          query.history.profileId,
          query.history.nativeSessionId,
        );
      }
      break;
    case 'messages': {
      if (query.conversationId !== undefined) {
        add(`${conversation}=?`, query.conversationId);
        order = seq;
      }
      if (query.messageId !== undefined) {
        add(`${messageId}=?`, query.messageId);
        index = 'records_chat_message_id';
      }
      if (query.originRunId !== undefined)
        add("json_extract(value,'$.originRunId')=?", query.originRunId);
      if (query.afterSeq !== undefined) add(`${seq}>?`, query.afterSeq);
      if (query.throughSeq !== undefined) add(`${seq}<=?`, query.throughSeq);
      if (query.human || query.latestHumanAt) add(human);
      if (query.latestHumanAt) {
        order = created;
        latest = true;
        limit = 1;
      }
      if (query.eventDecision) {
        add(decision);
        if (query.conversationId && query.latest) index = 'records_chat_message_decision';
      }
      if (query.cardResponses) {
        add("json_extract(value,'$.cardResponse') IS NOT NULL");
        index = 'records_chat_message_card_response';
      }
      // With ORDER BY seq SQLite otherwise chooses the whole conversation range for sparse lookups.
      if (query.sourceRef !== undefined) {
        add("json_extract(value,'$.sourceRef')=?", query.sourceRef);
        index = 'records_chat_message_source';
      }
      if (query.steeringRunId !== undefined) {
        add("json_extract(value,'$.steering.runId')=?", query.steeringRunId);
        index = 'records_chat_message_steering';
      }
      for (const [field, runId, lookup] of [
        ['userInputRequest', query.requestRunId, 'records_chat_message_request'],
        ['userInputReply', query.replyRunId, 'records_chat_message_reply'],
      ] as const) {
        if (runId === undefined) continue;
        add(`json_extract(value,'$.${field}.runId')=?`, runId);
        if (query.requestId !== undefined)
          add(`json_extract(value,'$.${field}.requestId')=?`, query.requestId);
        index = lookup;
      }
      if (query.from !== undefined || query.to !== undefined) {
        const dates: string[] = [];
        const times: string[] = [];
        if (query.from !== undefined) {
          dates.push(`${storedTime(created)}>=julianday(?)`);
          times.push(query.from);
        }
        if (query.to !== undefined) {
          dates.push(`${storedTime(created)}<=julianday(?)`);
          times.push(query.to);
        }
        if (query.messageIds?.length) {
          // Select row IDs via independent indexes before loading diagnostic message bodies.
          byRowid = true;
          add(
            `rowid IN (
            SELECT rowid FROM ${table} INDEXED BY records_chat_message_time
            WHERE ${owner} AND collection='conversation-messages' AND ${dates.join(' AND ')}
            UNION ALL SELECT rowid FROM ${table} INDEXED BY records_chat_message_id
            WHERE ${owner} AND collection='conversation-messages' AND ${messageId} IN (SELECT value FROM json_each(?)))`,
            ...scope,
            ...times,
            ...scope,
            JSON.stringify(query.messageIds),
          );
        } else {
          add(dates.join(' AND '), ...times);
          index = 'records_chat_message_time';
        }
      } else if (query.messageIds) {
        add(`${messageId} IN (SELECT value FROM json_each(?))`, JSON.stringify(query.messageIds));
        index = 'records_chat_message_id';
      }
      break;
    }
    case 'work': {
      const scoped = query.conversationId !== undefined;
      if (scoped) {
        add(`${workConversation}=?`, query.conversationId!);
      }
      if (query.unfinished) {
        add(unfinished);
        index = 'records_chat_work_unfinished';
      }
      if (query.nonterminal) {
        add(nonterminal);
        index = 'records_chat_work_nonterminal';
      }
      if (query.historyExceptionsAfter !== undefined) {
        const exceptional = `json_extract(value,'$.background') IS NOT NULL OR json_extract(value,'$.outcomeUnconfirmed')=1 OR ${unfinished}`;
        // This predicate matches the sparse index. Only ordinary cancelled turns depend on their queue position.
        add(`(${exceptional} OR json_extract(value,'$.view.state')='cancelled')`);
        index = 'records_chat_work_history_exceptions';
        add(
          `(${exceptional} OR rowid>(
            SELECT rowid FROM ${table} WHERE ${owner} AND collection='conversation-work' AND id=?))`,
          ...scope,
          query.historyExceptionsAfter,
        );
      }
      if (query.clientMessageId !== undefined) {
        add("json_extract(value,'$.clientMessageId')=?", query.clientMessageId);
      }
      if (query.from !== undefined || query.to !== undefined) {
        index = 'records_chat_work_time';
        const time = storedTime("json_extract(value,'$.view.updatedAt')");
        if (query.from !== undefined) add(`${time}>=julianday(?)`, query.from);
        if (query.to !== undefined) add(`${time}<=julianday(?)`, query.to);
      }
      const messages = query.windowMessageIds ?? query.messageIds;
      const runs = query.windowMessageIds ?? query.runIds;
      if (messages && !runs) {
        add(`${workMessage} IN (SELECT value FROM json_each(?))`, JSON.stringify(messages));
        index = 'records_chat_work_message';
      } else if (!messages && runs) {
        add(
          `${workRun} IS NOT NULL AND ${workRun} IN (SELECT value FROM json_each(?))`,
          JSON.stringify(runs),
        );
        index = 'records_chat_work_run';
      } else if (messages && runs) {
        const inConversation = scoped ? ` AND ${workConversation}=?` : '';
        const where = `WHERE ${owner} AND collection='conversation-work'${inConversation}`;
        const keys = scoped ? [...scope, query.conversationId!] : scope;
        const parts = [
          `SELECT rowid FROM ${table} INDEXED BY records_chat_work_message ${where} AND ${workMessage} IN (SELECT value FROM json_each(?))`,
          `SELECT rowid FROM ${table} INDEXED BY records_chat_work_run ${where} AND ${workRun} IS NOT NULL AND ${workRun} IN (SELECT value FROM json_each(?))`,
        ];
        const values = [...keys, JSON.stringify(messages), ...keys, JSON.stringify(runs)];
        if (query.windowMessageIds) {
          parts.push(
            `SELECT rowid FROM ${table} INDEXED BY records_chat_work_nonterminal ${where} AND ${nonterminal}`,
            `SELECT rowid FROM (SELECT rowid FROM ${table} INDEXED BY records_chat_work_conversation ${where} ORDER BY rowid DESC LIMIT 1)`,
          );
          values.push(...keys, ...keys);
        }
        add(`rowid IN (${parts.join(' UNION ALL ')})`, ...values);
        byRowid = true;
      }
      break;
    }
    case 'deliveries': {
      index = 'records_chat_delivery_message';
      if (query.messageIds)
        add(`${messageId} IN (SELECT value FROM json_each(?))`, JSON.stringify(query.messageIds));
      if (query.conversationId !== undefined)
        add(
          `${messageId} IN (SELECT ${messageId} FROM ${table} INDEXED BY records_chat_message_seq
          WHERE ${owner} AND collection='conversation-messages' AND ${conversation}=?)`,
          ...scope,
          query.conversationId,
        );
      break;
    }
    case 'runs': {
      if (query.conversationId !== undefined) {
        add("json_extract(value,'$')=?", query.conversationId);
      }
      if (query.includeRunIds) {
        // The unary + on the text key preserves the JSON expression index's affinity for this join.
        const sameConversation =
          query.conversationId === undefined
            ? ''
            : " AND json_extract(w.value,'$.view.conversationId')=?";
        add(
          `(id IN (SELECT value FROM json_each(?)) OR NOT EXISTS (
          SELECT 1 FROM ${table} AS w
          WHERE w.tenant=${table}.tenant AND w.account=${table}.account AND w.agent=${table}.agent
            AND w.collection='conversation-work' AND json_extract(w.value,'$.view.runId')=+${table}.id${sameConversation}))`,
          JSON.stringify(query.includeRunIds),
          ...(query.conversationId === undefined ? [] : [query.conversationId]),
        );
      }
      break;
    }
    case 'changes':
      add('id>?', query.after.toString().padStart(16, '0'));
      order = 'id';
      break;
    default:
      throw new ApplicationError('invalid_request', 'Unknown conversation query');
  }
  if (limit !== undefined) {
    if (!Number.isSafeInteger(limit) || limit < 0)
      throw new ApplicationError('invalid_request', 'Invalid conversation row limit');
    args.push(limit);
  }
  const rows = db
    .prepare(
      `SELECT id,revision,value FROM ${table} ${byRowid ? 'NOT INDEXED' : index ? 'INDEXED BY ' + index : ''}
     WHERE ${clauses.join(' AND ')} ORDER BY ${order} ${latest ? 'DESC' : 'ASC'} ${limit === undefined ? '' : 'LIMIT ?'}`,
    )
    .all(...args);
  return latest ? rows.reverse() : rows;
}
