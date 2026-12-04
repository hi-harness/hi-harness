import { beginTransaction } from './sqlite/transaction.js';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import {
  ApplicationError,
  type PromptCapture,
  type PromptCaptureSettings,
  type PromptCaptureSource,
  type RequestContext,
} from '@hh/contracts';
import type { PromptCaptureStore } from '@hh/model-usage';
import type { SqliteStorageAdapterHandle } from './sqlite/index.js';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
export const promptCaptureLimits = {
  retentionDays: 7,
  maxTotalBytes: 8 * 1024 * 1024,
  maxCaptureBytes: 256 * 1024,
};
const scope = (context: RequestContext) =>
  [
    context.scope.tenantId,
    context.scope.accountId,
    context.scope.agentId,
    context.principalId,
  ] as const;
const owner = 'tenant=? AND account=? AND agent=? AND principal=?';
export const promptCaptureExpiry = () =>
  new Date(Date.now() - promptCaptureLimits.retentionDays * 86400000).toISOString();

export function attachPromptCaptureSqlite(
  storage: Pick<SqliteStorageAdapterHandle, 'runSqlite'>,
  pruneLocally = true,
): PromptCaptureStore {
  async function settings(
    context: RequestContext,
    enabled?: boolean,
  ): Promise<PromptCaptureSettings> {
    return storage.runSqlite((db) => {
      if (enabled === true)
        db.prepare('INSERT OR IGNORE INTO prompt_capture_enabled VALUES (?,?,?,?,?)').run(
          ...scope(context),
          new Date().toISOString(),
        );
      else if (enabled === false)
        db.prepare('DELETE FROM prompt_capture_enabled WHERE ' + owner).run(...scope(context));
      return {
        ...promptCaptureLimits,
        enabled: !!db
          .prepare('SELECT 1 FROM prompt_capture_enabled WHERE ' + owner)
          .get(...scope(context)),
      };
    });
  }
  return {
    settings,
    async record(
      context: RequestContext,
      observationId: string,
      source: PromptCaptureSource,
      content: () => Record<string, string>,
      capturedAt = new Date().toISOString(),
      captureId?: string,
    ) {
      if (capturedAt < promptCaptureExpiry()) return;
      const enabled = (db: import('node:sqlite').DatabaseSync) =>
        !!db
          .prepare('SELECT 1 FROM prompt_capture_enabled WHERE ' + owner + ' AND enabled_at<=?')
          .get(...scope(context), capturedAt);
      if (!(await storage.runSqlite(enabled))) return;
      const value = content();
      const sections = Object.entries(value).map(([name, text]) => ({
        name,
        bytes: Buffer.byteLength(text),
      }));
      if (
        !sections.length ||
        sections.reduce((sum, section) => sum + section.bytes, 0) >
          promptCaptureLimits.maxCaptureBytes
      )
        return;
      const raw = JSON.stringify(value);
      if (Buffer.byteLength(raw) > promptCaptureLimits.maxCaptureBytes) return;
      const body = await compress(raw);
      await storage.runSqlite((db) => {
        // Check again after compression so a disabled capture cannot be written late.
        if (!enabled(db)) return;
        const transactionScope = beginTransaction(db);
        try {
          db.prepare('DELETE FROM prompt_captures WHERE captured_at < ?').run(
            promptCaptureExpiry(),
          );
          db.prepare('INSERT INTO prompt_captures VALUES (?,?,?,?,?,?,?,?,?,?)').run(
            ...scope(context),
            captureId ?? randomUUID(),
            observationId,
            capturedAt,
            source,
            JSON.stringify(sections),
            body,
          );
          if (pruneLocally)
            db.prepare(
              `DELETE FROM prompt_captures WHERE id IN (
            SELECT id FROM (
              SELECT id, SUM(length(body)) OVER newest AS bytes, ROW_NUMBER() OVER newest AS entries
              FROM prompt_captures
              WINDOW newest AS (ORDER BY captured_at DESC, rowid DESC ROWS UNBOUNDED PRECEDING)
            ) WHERE bytes > ? OR entries > 200
          )`,
            ).run(promptCaptureLimits.maxTotalBytes);
          transactionScope.commit();
        } catch (error) {
          transactionScope.rollback();
          throw error;
        }
      });
    },
    async prompt(context: RequestContext, id: string): Promise<PromptCapture> {
      const row = await storage.runSqlite((db) =>
        db
          .prepare(
            `SELECT id, observation_id AS observationId, source, captured_at AS capturedAt,
          sections, body FROM prompt_captures WHERE ${owner} AND id=? AND captured_at>=?`,
          )
          .get(...scope(context), id, promptCaptureExpiry()),
      );
      if (!row) throw new ApplicationError('not_found', 'Prompt capture unavailable');
      return {
        id: String(row.id),
        observationId: String(row.observationId),
        source: row.source as PromptCaptureSource,
        capturedAt: String(row.capturedAt),
        sections: JSON.parse(String(row.sections)) as PromptCapture['sections'],
        content: JSON.parse(
          (
            await decompress(row.body as Uint8Array, {
              maxOutputLength: promptCaptureLimits.maxCaptureBytes,
            })
          ).toString(),
        ) as PromptCapture['content'],
      };
    },
  };
}
