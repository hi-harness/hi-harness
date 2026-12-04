import { DatabaseSync } from 'node:sqlite';
import {
  ApplicationError,
  dataScopeKey,
  modelUsageSources,
  type BackgroundBudgetUsage,
  type DataScope,
  type ModelUsageSource,
  type ModelUsageTotals,
} from '@hh/contracts';
import type { ModelUsageStore, PromptCaptureStore, UsageAggregate } from '@hh/model-usage';
import { attachPromptCaptureSqlite, promptCaptureExpiry, promptCaptureLimits } from '../prompts.js';
import { attachModelUsageSqlite } from '../usage.js';
import type { SqliteV2File, SqliteV2Layout } from './layout.js';
import { createSqliteV2Memory } from './memory.js';
import type { SqliteV2Select } from './storage.js';

const sum = (first: number | null, second: number | null) =>
  first === null && second === null ? null : (first ?? 0) + (second ?? 0);

const totalsFields = [
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'cachedInputTokens',
  'cacheWriteTokens',
  'reasoningOutputTokens',
  'cacheEligibleInputTokens',
] as const satisfies readonly (keyof ModelUsageTotals)[];

function mergeUsage(rows: readonly UsageAggregate[]) {
  const groups = new Map<string, UsageAggregate>();
  const key = ({ date, scenario, stage, sessionId, model, provider }: UsageAggregate) => [
    date,
    scenario,
    stage,
    sessionId,
    model,
    provider,
  ];
  for (const row of rows) {
    const id = JSON.stringify(key(row));
    const existing = groups.get(id);
    if (!existing) {
      groups.set(id, { ...row, totals: { ...row.totals } });
      continue;
    }
    if (Buffer.compare(Buffer.from(row.title), Buffer.from(existing.title)) > 0)
      existing.title = row.title;
    const totals = existing.totals;
    totals.calls += row.totals.calls;
    totals.usageCalls += row.totals.usageCalls;
    totals.cacheCalls += row.totals.cacheCalls;
    for (const field of totalsFields) totals[field] = sum(totals[field], row.totals[field]);
    totals.cacheHitRate =
      totals.cacheEligibleInputTokens && totals.cachedInputTokens !== null
        ? totals.cachedInputTokens / totals.cacheEligibleInputTokens
        : null;
  }
  return [...groups.values()].sort((first, second) => {
    const a = key(first);
    const b = key(second);
    for (let i = 0; i < a.length; i++) {
      const left = a[i]!;
      const right = b[i]!;
      if (left === right) continue;
      if (left === null) return -1;
      if (right === null) return 1;
      return Buffer.compare(Buffer.from(left), Buffer.from(right));
    }
    return 0;
  });
}

type VisiblePrompt = {
  id: string;
  principal: string;
  row: number;
  timestamp: string;
  bytes: number;
};

export function createSqliteV2Intelligence(layout: SqliteV2Layout, select: SqliteV2Select) {
  const stores = new WeakMap<
    SqliteV2File,
    { usage: ModelUsageStore; prompts: PromptCaptureStore }
  >();
  function store(file: SqliteV2File) {
    const existing = stores.get(file);
    if (existing) return existing;
    // The caller holds this file's queue and chooses whether to capture writes.
    const binding = {
      runSqlite: async <T>(operation: (database: DatabaseSync) => T | Promise<T>) =>
        operation(file.database),
    };
    const result = {
      usage: attachModelUsageSqlite(binding, {
        recordTable: file.recordTable,
        conversationTable: 'conversation_records',
        openConversations(context) {
          const path = layout.getAgent(context.scope)?.files.conversations.path;
          if (!path) throw new Error('storage_v2_missing_conversations');
          const database = new DatabaseSync(path, { readOnly: true });
          try {
            database.exec('BEGIN');
            return database;
          } catch (error) {
            database.close();
            throw error;
          }
        },
      }),
      prompts: attachPromptCaptureSqlite(binding, false),
    };
    stores.set(file, result);
    return result;
  }
  const withStats = <T>(
    scope: DataScope,
    write: boolean,
    operation: (ports: ReturnType<typeof store>) => Promise<T>,
  ) => select(scope, 'stats', write, (file) => operation(store(file)));

  const sameAccount = (scope: DataScope) =>
    layout
      .listAgents()
      .filter(
        ({ scope: agent }) =>
          agent.tenantId === scope.tenantId && agent.accountId === scope.accountId,
      );
  async function visiblePrompts(): Promise<Map<string, VisiblePrompt[]>> {
    const all = layout.listAgents();
    const ranked: (VisiblePrompt & { key: string })[] = [];
    const cutoff = promptCaptureExpiry();
    for (const { scope } of all) {
      const key = dataScopeKey(scope);
      const rows = await select(
        scope,
        'stats',
        false,
        (file) =>
          file.database
            .prepare(
              `SELECT id, principal, rowid AS row, captured_at AS timestamp, length(body) AS bytes
           FROM prompt_captures WHERE captured_at>=? ORDER BY captured_at DESC,rowid DESC LIMIT 200`,
            )
            .all(cutoff) as unknown as VisiblePrompt[],
      );
      ranked.push(...rows.map((row) => ({ ...row, key })));
    }
    ranked.sort(
      (first, second) =>
        second.timestamp.localeCompare(first.timestamp) ||
        first.key.localeCompare(second.key) ||
        second.row - first.row,
    );
    const retained = new Map<string, VisiblePrompt[]>();
    let bytes = 0;
    for (const row of ranked.slice(0, 200)) {
      bytes += row.bytes;
      if (bytes > promptCaptureLimits.maxTotalBytes) break;
      const selected = retained.get(row.key);
      if (selected) selected.push(row);
      else retained.set(row.key, [row]);
    }
    return retained;
  }

  let promptTail = Promise.resolve();
  const usage: ModelUsageStore = {
    async accountTotals(context, start, end) {
      const totals = Object.fromEntries(
        modelUsageSources.map((source) => [source, { calls: 0, usageCalls: 0, totalTokens: null }]),
      ) as Record<ModelUsageSource, BackgroundBudgetUsage>;
      for (const { scope } of sameAccount(context.scope)) {
        const partial = await withStats(scope, false, (port) =>
          port.usage.accountTotals(context, start, end),
        );
        for (const source of modelUsageSources) {
          const next = partial[source];
          const current = totals[source];
          current.calls += next.calls;
          current.usageCalls += next.usageCalls;
          current.totalTokens = sum(current.totalTokens, next.totalTokens);
        }
      }
      return totals;
    },
    upsert: (context, observation) =>
      withStats(context.scope, true, (port) => port.usage.upsert(context, observation)),
    recordCall: (context, id, call) =>
      withStats(context.scope, true, (port) => port.usage.recordCall(context, id, call)),
    async operations(context, ...args) {
      const data = await withStats(context.scope, false, (port) =>
        port.usage.operations(context, ...args),
      );
      const retained = (await visiblePrompts()).get(dataScopeKey(context.scope)) ?? [];
      const ids = new Set(
        retained.filter(({ principal }) => principal === context.principalId).map(({ id }) => id),
      );
      return {
        ...data,
        items: data.items.map((item) => ({
          ...item,
          prompts: item.prompts.filter(({ id }) => ids.has(id)),
          ...(item.calls && {
            calls: item.calls.map(({ response, ...call }) => ({
              ...call,
              ...(response && ids.has(response.id) && { response }),
            })),
          }),
        })),
      };
    },
    async aggregate(context, start, end, offset, filter) {
      if (!filter?.allAgents)
        return withStats(context.scope, false, (port) =>
          port.usage.aggregate(context, start, end, offset, filter),
        );
      const rows: UsageAggregate[] = [];
      for (const { scope } of sameAccount(context.scope))
        rows.push(
          ...(await withStats(scope, false, (port) =>
            port.usage.aggregate({ ...context, scope }, start, end, offset, {
              ...filter,
              allAgents: false,
            }),
          )),
        );
      return mergeUsage(rows);
    },
  };

  const prompts: PromptCaptureStore = {
    settings: (context, enabled) =>
      withStats(context.scope, enabled !== undefined, (port) =>
        port.prompts.settings(context, enabled),
      ),
    record(context, ...args) {
      const work = promptTail.then(async () => {
        const changed = await select(context.scope, 'stats', true, async (file) => {
          const counter = file.database.prepare('SELECT total_changes() AS changes');
          const before = counter.get()?.changes;
          await store(file).prompts.record(context, ...args);
          return before !== counter.get()?.changes;
        });
        if (!changed) return;
        const retained = await visiblePrompts();
        const excluded = 'rowid NOT IN (SELECT value FROM json_each(?))';
        for (const { scope } of layout.listAgents()) {
          const keep = JSON.stringify(
            (retained.get(dataScopeKey(scope)) ?? []).map(({ row }) => row),
          );
          const hasVictim = await select(scope, 'stats', false, (file) =>
            file.database
              .prepare(`SELECT 1 FROM prompt_captures WHERE ${excluded} LIMIT 1`)
              .get(keep),
          );
          if (!hasVictim) continue;
          await select(scope, 'stats', true, (file) =>
            file.database.prepare(`DELETE FROM prompt_captures WHERE ${excluded}`).run(keep),
          );
        }
      });
      promptTail = work.catch(() => {});
      return work;
    },
    async prompt(context, id) {
      const retained = (await visiblePrompts()).get(dataScopeKey(context.scope)) ?? [];
      if (!retained.some((row) => row.id === id && row.principal === context.principalId))
        throw new ApplicationError('not_found', 'Prompt capture unavailable');
      return withStats(context.scope, false, (port) => port.prompts.prompt(context, id));
    },
  };

  return { usage, prompts, memory: createSqliteV2Memory(layout, select) };
}
