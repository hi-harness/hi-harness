import { z } from 'zod';

const id = z.string().min(1).max(128);
export const breadcrumbSchema = z.object({
  at: z.string().max(40).datetime(),
  source: z.enum(['ui', 'activity', 'execution']),
  phase: z.string().regex(/^[a-z_]{1,40}$/),
  page: z
    .string()
    .regex(/^[a-z][a-z0-9:-]{0,63}$/)
    .optional(),
  action: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_.]{0,79}$/)
    .optional(),
  scope: z.object({ tenantId: id, accountId: id, agentId: id }).optional(),
  runId: id.optional(),
  nativeRunId: id.optional(),
  eventId: id.optional(),
  batchId: id.optional(),
  targetId: id.optional(),
  targetType: z.enum(['main_session', 'goal_session']).optional(),
  tool: id.optional(),
  state: z
    .string()
    .regex(/^[a-z_]{1,40}$/)
    .optional(),
  failureReason: z
    .string()
    .regex(/^[a-z_]{1,100}$/)
    .optional(),
  count: z.number().int().nonnegative().max(1_000_000).optional(),
  doCount: z.number().int().nonnegative().max(1_000_000).optional(),
  waitCount: z.number().int().nonnegative().max(1_000_000).optional(),
  recordCount: z.number().int().nonnegative().max(1_000_000).optional(),
});
export const breadcrumbBatchSchema = z.object({
  kind: z.literal('breadcrumbs'),
  entries: z.array(breadcrumbSchema).max(16),
  dropped: z.number().int().nonnegative().max(1_000_000),
});
type Breadcrumb = z.infer<typeof breadcrumbSchema>;

/** Only selected metadata enters this ring. Never retain event bodies or UI text. */
export function createRecentBreadcrumbs(clock = Date.now) {
  const entries: { value: Breadcrumb; bytes: number; time: number }[] = [];
  let bytes = 0;
  let dropped = 0;
  let view: Breadcrumb | undefined;
  const prune = () => {
    while (entries.length && entries[0]!.time < clock() - 300_000) bytes -= entries.shift()!.bytes;
  };
  return {
    add(value: unknown) {
      const parsed = breadcrumbSchema.safeParse(value);
      if (!parsed.success) {
        dropped++;
        return;
      }
      const entry = parsed.data;
      if (Date.parse(entry.at) < clock() - 300_000 || Date.parse(entry.at) > clock() + 60_000)
        return;
      prune();
      const size = Buffer.byteLength(JSON.stringify(entry));
      entries.push({ value: entry, bytes: size, time: Date.parse(entry.at) });
      entries.sort((a, b) => a.time - b.time);
      bytes += size;
      if (
        entry.source === 'ui' &&
        entry.phase === 'view' &&
        (!view || Date.parse(entry.at) >= Date.parse(view.at))
      )
        view = {
          at: entry.at,
          source: 'ui',
          phase: 'view',
          ...(entry.page ? { page: entry.page } : {}),
          ...(entry.targetId ? { targetId: entry.targetId } : {}),
        };
      // Reserve space for the current view, array separators and budget metadata.
      while (entries.length > 64 || bytes > 31 * 1024) {
        bytes -= entries.shift()!.bytes;
        dropped++;
      }
    },
    discard(count: number) {
      dropped += count;
    },
    clear() {
      entries.length = 0;
      bytes = 0;
      dropped = 0;
      view = undefined;
    },
    snapshot() {
      prune();
      return { entries: entries.map(({ value }) => value), view, dropped, bytes };
    },
  };
}
