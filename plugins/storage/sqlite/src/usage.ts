import type { DatabaseSync } from 'node:sqlite';
import type { RequestContext } from '@hh/contracts';
import type { RecordTable } from './sqlite/record-table.js';
import type { SqliteStorageAdapterHandle } from './sqlite/index.js';
import { promptCaptureExpiry } from './prompts.js';
import type { ModelUsageStore, UsageAggregate } from '@hh/model-usage';
import {
  ApplicationError,
  modelUsageSources,
  type BackgroundBudgetUsage,
  type ModelUsageSource,
} from '@hh/contracts';
import type { ModelUsageCall, ModelUsageOperation, PromptCaptureSummary } from '@hh/contracts';

// Project the original graph rows into their own scenario without rewriting the ledger.
const scenarioSql = `CASE
  WHEN scenario='memory_generation' AND id LIKE 'memory-graph:%' THEN 'memory_graph'
  ELSE scenario END`;
const stage = `CASE
  WHEN id LIKE 'subagent:%' THEN 'subagent'
  WHEN scenario='memory_generation' AND id LIKE 'memory-recall:%' THEN 'memory_recall'
  WHEN scenario='memory_generation' AND id LIKE 'memory-embedding:%' THEN 'memory_embedding'
  ELSE ${scenarioSql} END`;

// Receipts are detail records only. The Run ledger remains the source for totals and budgets.
const callCollection = 'model-call-receipts';
const callPrefix = (...parts: string[]) => JSON.stringify(parts).slice(0, -1) + ',';
const unpackCapture = ({ sections, ...row }: Record<string, unknown>) =>
  ({ ...row, sections: JSON.parse(String(sections)) }) as PromptCaptureSummary;

/** Dedicated ledger, on the existing database queue; no prompts, messages or credentials. */
export function attachModelUsageSqlite(
  storage: Pick<SqliteStorageAdapterHandle, 'runSqlite'>,
  options?: {
    recordTable: RecordTable;
    conversationTable: RecordTable;
    openConversations(context: RequestContext): DatabaseSync;
  },
): ModelUsageStore {
  const table = options?.recordTable ?? 'records';
  const conversations = options?.conversationTable ?? 'records';
  let nextCleanup = 0;
  return {
    accountTotals: (context, start, end) =>
      storage.runSqlite((db) => {
        const result = {} as Record<ModelUsageSource, BackgroundBudgetUsage>;
        for (const source of modelUsageSources) {
          const row = db
            .prepare(
              `SELECT COUNT(*) AS calls, COUNT(input_tokens) AS usageCalls,
          SUM(input_tokens + output_tokens) AS totalTokens FROM model_usage
          WHERE tenant=? AND account=? AND source=? AND occurred_at>=? AND occurred_at<?`,
            )
            .get(
              context.scope.tenantId,
              context.scope.accountId,
              source,
              start,
              end,
            ) as unknown as BackgroundBudgetUsage;
          result[source] = { ...row };
        }
        return result;
      }),
    operations: (context, start, end, filters) =>
      storage.runSqlite((db) => {
        const scope = [
          context.scope.tenantId,
          context.scope.accountId,
          context.scope.agentId,
        ] as const;
        const rows = db
          .prepare(
            `SELECT id, occurred_at AS occurredAt, model, provider, title,
          ${scenarioSql} AS scenario, ${stage} AS stage, session_id AS sessionId,
          input_tokens AS inputTokens, output_tokens AS outputTokens, cache_read_tokens AS cachedInputTokens,
          cache_write_tokens AS cacheWriteTokens, reasoning_tokens AS reasoningOutputTokens
          FROM model_usage WHERE tenant=? AND account=? AND agent=? AND occurred_at>=? AND occurred_at<?
          ${filters.scenario ? `AND ${scenarioSql}=?` : ''}
          ${filters.sessionId ? 'AND session_id=?' : ''}
          ${filters.stage ? `AND ${stage}=?` : ''}
          ORDER BY occurred_at DESC, id DESC LIMIT 101`,
          )
          .all(
            ...scope,
            start,
            end,
            ...(filters.scenario ? [filters.scenario] : []),
            ...(filters.sessionId ? [filters.sessionId] : []),
            ...(filters.stage ? [filters.stage] : []),
          );
        const conversationDatabase = options?.openConversations(context);
        try {
          const runTrigger = (conversationDatabase ?? db).prepare(`
          SELECT coalesce(json_extract(work.value, '$.trigger.kind'),
            CASE WHEN json_extract(message.value, '$.role')='user'
              AND json_extract(message.value, '$.origin') IS NULL THEN 'human' END) AS kind,
            substr(coalesce(json_extract(work.value, '$.trigger.summary'),
              CASE WHEN json_extract(message.value, '$.role')='user'
                AND json_extract(message.value, '$.origin') IS NULL
              THEN coalesce(json_extract(message.value, '$.displayText'),
                json_extract(message.value, '$.text')) END), 1, 160) AS summary
          FROM ${conversations} AS work
          LEFT JOIN ${conversations} AS message ON message.tenant=work.tenant AND message.account=work.account
            AND message.agent=work.agent AND message.collection='conversation-messages'
            AND json_extract(message.value, '$.messageId')=json_extract(work.value, '$.view.messageId')
            AND json_extract(message.value, '$.conversationId')=json_extract(work.value, '$.view.conversationId')
          WHERE work.tenant=? AND work.account=? AND work.agent=? AND work.collection='conversation-work'
            AND json_extract(work.value, '$.view.runId')=?
            AND json_extract(work.value, '$.origin.principalId')=?
            AND json_extract(work.value, '$.view.conversationId')=?
          LIMIT 1
        `);
          const cutoff = promptCaptureExpiry();
          const prompts =
            db.prepare(`SELECT id, source, captured_at AS capturedAt, sections FROM prompt_captures
          WHERE tenant=? AND account=? AND agent=? AND principal=? AND observation_id=?
          AND captured_at>=? ORDER BY captured_at DESC, rowid DESC`);
          const calls = db.prepare(`SELECT value FROM ${table}
          WHERE tenant=? AND account=? AND agent=? AND collection=? AND id>=? AND id<?
          ORDER BY id DESC LIMIT 100`);
          const response = db.prepare(`SELECT id, source, captured_at AS capturedAt, sections
          FROM prompt_captures WHERE tenant=? AND account=? AND agent=? AND principal=?
          AND observation_id=? AND source='provider_response' AND captured_at>=? LIMIT 1`);
          return {
            hasMore: rows.length > 100,
            items: rows
              .slice(0, 100)
              .map(
                ({
                  id,
                  occurredAt,
                  model,
                  provider,
                  title,
                  scenario,
                  stage,
                  sessionId,
                  ...fields
                }) => {
                  const observed = String(id).startsWith('run:')
                    ? runTrigger.get(...scope, String(id).slice(4), context.principalId, sessionId!)
                    : undefined;
                  const summary =
                    typeof observed?.summary === 'string'
                      ? observed.summary.replace(/\s+/g, ' ').trim()
                      : '';
                  return {
                    id,
                    occurredAt,
                    scenario,
                    stage,
                    sessionId,
                    title,
                    ...(observed?.kind
                      ? { trigger: { kind: observed.kind, ...(summary ? { summary } : {}) } }
                      : {}),
                    model,
                    provider,
                    usage:
                      fields.inputTokens === null
                        ? null
                        : Object.fromEntries(
                            Object.entries(fields).filter(([, value]) => value !== null),
                          ),
                    prompts: prompts
                      .all(...scope, context.principalId, id!, cutoff)
                      .map(unpackCapture),
                    ...(String(id).startsWith('run:')
                      ? {
                          calls: calls
                            .all(
                              ...scope,
                              callCollection,
                              callPrefix(context.principalId, String(id)) + '"' + cutoff,
                              callPrefix(context.principalId, String(id)) + '~',
                            )
                            .reverse()
                            .map(({ value }) => {
                              const call = JSON.parse(String(value)) as ModelUsageCall;
                              const captured = response.get(
                                ...scope,
                                context.principalId,
                                call.id,
                                cutoff,
                              );
                              return {
                                ...call,
                                ...(captured ? { response: unpackCapture(captured) } : {}),
                              };
                            }),
                        }
                      : {}),
                  } as ModelUsageOperation;
                },
              ),
          };
        } finally {
          conversationDatabase?.close();
        }
      }),
    recordCall: (context, observationId, call) =>
      storage.runSqlite((db) => {
        const key = [
          context.scope.tenantId,
          context.scope.accountId,
          context.scope.agentId,
          callCollection,
        ] as const;
        const prefix = callPrefix(context.principalId);
        db.prepare(`INSERT OR IGNORE INTO ${table} VALUES (?,?,?,?,?,1,?)`).run(
          ...key,
          JSON.stringify([context.principalId, observationId, call.capturedAt, call.id]),
          JSON.stringify(call),
        );
        db.prepare(
          `DELETE FROM ${table} WHERE rowid IN (
          SELECT rowid FROM ${table} WHERE tenant=? AND account=? AND agent=? AND collection=? AND id>=? AND id<?
          AND json_extract(value, '$.capturedAt') < ?
        )`,
        ).run(...key, prefix, prefix + '~', promptCaptureExpiry());
        db.prepare(
          `DELETE FROM ${table} WHERE rowid IN (
          SELECT rowid FROM ${table} WHERE tenant=? AND account=? AND agent=? AND collection=? AND id>=? AND id<?
          ORDER BY rowid DESC LIMIT -1 OFFSET 1000
        )`,
        ).run(...key, prefix, prefix + '~');
      }),
    upsert: (context, value) =>
      storage.runSqlite((db) => {
        if (Date.now() >= nextCleanup) {
          const now = Date.now();
          db.prepare('DELETE FROM model_usage WHERE occurred_at < ?').run(
            new Date(now - 366 * 86400000).toISOString(),
          );
          db.prepare('DELETE FROM prompt_captures WHERE captured_at < ?').run(
            promptCaptureExpiry(),
          );
          nextCleanup = now + 86400000;
        }
        const u = value.usage;
        const result = db
          .prepare(
            `INSERT INTO model_usage (
        tenant, account, agent, id, occurred_at, sequence, scenario, session_id, title,
        model, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, source
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant, account, agent, id) DO UPDATE SET
        sequence=excluded.sequence,
        model=COALESCE(excluded.model, model_usage.model),
        provider=COALESCE(excluded.provider, model_usage.provider),
        input_tokens=COALESCE(excluded.input_tokens, model_usage.input_tokens),
        output_tokens=COALESCE(excluded.output_tokens, model_usage.output_tokens),
        cache_read_tokens=COALESCE(excluded.cache_read_tokens, model_usage.cache_read_tokens),
        cache_write_tokens=COALESCE(excluded.cache_write_tokens, model_usage.cache_write_tokens),
        reasoning_tokens=COALESCE(excluded.reasoning_tokens, model_usage.reasoning_tokens)
      WHERE excluded.sequence > model_usage.sequence
        AND excluded.scenario = model_usage.scenario AND excluded.session_id = model_usage.session_id`,
          )
          .run(
            context.scope.tenantId,
            context.scope.accountId,
            context.scope.agentId,
            value.id,
            value.occurredAt,
            value.sequence,
            value.scenario,
            value.sessionId,
            value.title,
            value.model ?? null,
            value.provider ?? null,
            u?.inputTokens ?? null,
            u?.outputTokens ?? null,
            u?.cachedInputTokens ?? null,
            u?.cacheWriteTokens ?? null,
            u?.reasoningOutputTokens ?? null,
            value.source ?? 'unknown',
          );
        // A stale sequence confirms an earlier successful write for this identity.
        // An incompatible identity must leave the source outbox pending.
        if (result.changes === 0) {
          const current = db
            .prepare(
              'SELECT scenario, session_id FROM model_usage WHERE tenant=? AND account=? AND agent=? AND id=?',
            )
            .get(context.scope.tenantId, context.scope.accountId, context.scope.agentId, value.id);
          if (current?.scenario !== value.scenario || current.session_id !== value.sessionId)
            throw new ApplicationError('conflict', 'Model usage observation identity changed');
        }
      }),
    aggregate: (context, start, end, offset, filter) =>
      storage.runSqlite((db) => {
        const rows = db
          .prepare(
            `SELECT
        strftime('%Y-%m-%d', occurred_at, ?) AS date, ${scenarioSql} AS scenario, ${stage} AS stage,
        session_id AS sessionId, MAX(title) AS title, model, provider,
        COUNT(*) AS calls, COUNT(input_tokens) AS usageCalls, COUNT(cache_read_tokens) AS cacheCalls,
        SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
        SUM(input_tokens + output_tokens) AS totalTokens, SUM(cache_read_tokens) AS cachedInputTokens,
        SUM(cache_write_tokens) AS cacheWriteTokens, SUM(reasoning_tokens) AS reasoningOutputTokens,
        SUM(CASE WHEN cache_read_tokens IS NOT NULL THEN input_tokens END) AS cacheEligibleInputTokens
        FROM model_usage WHERE tenant=? AND account=? ${filter?.allAgents ? '' : 'AND agent=?'} AND occurred_at>=? AND occurred_at<?
        ${filter?.source ? 'AND source=?' : ''}
        GROUP BY date, ${scenarioSql}, stage, session_id, model, provider ORDER BY date, scenario, stage, session_id, model, provider`,
          )
          .all(
            `${offset} minutes`,
            context.scope.tenantId,
            context.scope.accountId,
            ...(filter?.allAgents ? [] : [context.scope.agentId]),
            start,
            end,
            ...(filter?.source ? [filter.source] : []),
          );
        return rows.map((row) => {
          const { date, scenario, stage, sessionId, title, model, provider, ...totals } = row;
          return {
            date,
            scenario,
            stage,
            sessionId,
            title,
            model,
            provider,
            totals: {
              ...totals,
              cacheHitRate:
                Number(totals.cacheEligibleInputTokens) > 0
                  ? Number(totals.cachedInputTokens) / Number(totals.cacheEligibleInputTokens)
                  : null,
            },
          } as UsageAggregate;
        });
      }),
  };
}
