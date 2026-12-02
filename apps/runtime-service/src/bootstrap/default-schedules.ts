import { migrateDefaultTimezone } from './default-schedule-timezone.js';
import { dataQualityScope, migrateDataQualitySchedule } from './data-quality-schedule.js';
import { randomUUID } from 'node:crypto';
import { ApplicationError, hostTimezone, dataScopeKey, type RequestContext } from '@hh/contracts';
import type { ConversationService } from '@hh/conversations';
import { createPromptService } from '@hh/prompts';
import type { CreateScheduleInput, SchedulerService } from '@hh/scheduler';
import type { StorageService } from '@hh/storage';

type Kind = 'welcome' | 'dataQuality' | 'communicationReview';
interface DefaultSchedule {
  localTimezone?: true;
  input: CreateScheduleInput;
  scheduleId?: string;
}
const collection = 'default-schedules';
const recordId = (context: RequestContext, kind: Kind | 'selfCheck') =>
  JSON.stringify([context.principalId, kind]);

/** Host-owned identities let Decision distinguish default timers from source text. */
export async function defaultScheduleIds(storage: StorageService, context: RequestContext) {
  return storage.transaction(context, async (tx) => ({
    welcome: (await tx.get<DefaultSchedule>(collection, recordId(context, 'welcome')))?.value
      .scheduleId,
  }));
}

const prompts = createPromptService();
const communicationReview = (conversationId: string) =>
  prompts.render({
    id: 'schedule.communication-review',
    version: '1.1.0',
    variables: { conversationId },
  });

export async function needsLegacyReviewExcerpts(
  storage: Pick<StorageService, 'transaction'>,
  context: RequestContext,
  scheduleId: string,
  instruction: string,
  conversationId: string,
) {
  const record = await storage.transaction(context, (tx) =>
    tx.get<DefaultSchedule>(collection, recordId(context, 'communicationReview')),
  );
  if (record?.value.scheduleId !== scheduleId) return false;
  // Older customized plans can still depend on the host-provided excerpts.
  return !instruction.includes((await communicationReview(conversationId)).text.trim());
}

/** Startup policy owns two ordinary schedules; Scheduler remains unaware of their purpose. */
export function createDefaultSchedules(deps: {
  storage: StorageService;
  scheduler: SchedulerService;
  conversations: Pick<ConversationService, 'main'>;
}) {
  const initialized = new Map<string, Promise<void>>();
  async function ensure(
    context: RequestContext,
    kind: Kind,
    conversationId: string,
    canCreate: boolean,
  ) {
    const id = recordId(context, kind);
    const daily = kind === 'dataQuality' || kind === 'communicationReview';
    const template =
      kind === 'communicationReview'
        ? await communicationReview(conversationId)
        : kind === 'dataQuality'
          ? await prompts.render({
              id: 'schedule.data-quality',
              version: '1.1.0',
              variables: { scope: dataQualityScope(conversationId) },
            })
          : await prompts.render({
              id: 'schedule.welcome',
              version: '1.2.0',
              variables: {},
            });
    let record = await deps.storage.transaction(context, async (tx) => {
      const previous = await tx.get<DefaultSchedule>(collection, id);
      if (previous) return previous.value;
      if (!canCreate) return undefined;
      const value: DefaultSchedule = {
        localTimezone: true,
        input: {
          operationId: randomUUID(),
          source: { conversationId },
          rule:
            kind === 'welcome'
              ? { kind: 'once', at: new Date(Date.now() + 1000).toISOString() }
              : { kind: 'cron', expression: kind === 'dataQuality' ? '10 18 * * *' : '0 21 * * *' },
          timezone: hostTimezone(),
          ...(daily
            ? {
                target: { type: 'main_session' as const, id: conversationId },
                sessionPolicy: 'fresh' as const,
                startWindowSeconds: 7200,
              }
            : {}),
          instruction: template.text.trim(),
          missedFirePolicy: 'once',
        },
      };
      await tx.put(collection, { id, expectedRevision: null, value });
      return value;
    });
    if (!record) return;
    if (!record.scheduleId && !canCreate) return;
    const save = async () => {
      await deps.storage.transaction(context, async (tx) => {
        const current = (await tx.get<DefaultSchedule>(collection, id))!;
        await tx.put(collection, { id, expectedRevision: current.revision, value: record! });
      });
    };
    if (!record.scheduleId) {
      let schedule;
      try {
        schedule = await deps.scheduler.create(context, {
          ...record.input,
          target: record.input.target ?? { type: 'decision' },
        });
      } catch (error) {
        // A crash can leave an uncreated one-second timer. First let create recover any
        // already committed schedule; only an expired, uncreated intent needs a new time.
        if (
          !(error instanceof ApplicationError) ||
          error.code !== 'invalid_request' ||
          record.input.rule.kind !== 'once' ||
          Date.parse(record.input.rule.at) > Date.now()
        )
          throw error;
        record.input.rule = { kind: 'once', at: new Date(Date.now() + 1000).toISOString() };
        await save();
        schedule = await deps.scheduler.create(context, {
          ...record.input,
          target: { type: 'decision' },
        });
      }
      record.scheduleId = schedule.scheduleId;
      await save();
    }
    if (kind === 'dataQuality' && !record.localTimezone) {
      const migrated = await migrateDefaultTimezone(
        deps.scheduler,
        context,
        record.scheduleId,
        kind,
      );
      if (migrated === false) return;
      record.localTimezone = true;
      await save();
    }
    if (kind === 'dataQuality' && record.input.instruction !== template.text.trim()) {
      void migrateDataQualitySchedule(deps.scheduler, context, record.scheduleId);
    }
    if (
      kind === 'dataQuality' ||
      (kind === 'communicationReview' && record.input.instruction === template.text.trim())
    )
      return;
    let schedule;
    try {
      schedule = await deps.scheduler.get(context, record.scheduleId);
    } catch (error) {
      if (!(error instanceof ApplicationError) || error.code !== 'not_found') throw error;
      // Explicit tool deletion is retained; restarting does not resurrect a removed timer.
    }
    // Update the live plan, preserving the original create input for idempotent recovery.
    if (
      (schedule?.state === 'active' || schedule?.state === 'paused') &&
      schedule.instruction === record.input.instruction &&
      schedule.instruction !== template.text.trim()
    ) {
      try {
        await deps.scheduler.update(context, schedule.scheduleId, schedule.version, {
          instruction: template.text.trim(),
        });
      } catch (error) {
        if (
          kind !== 'communicationReview' ||
          !(error instanceof ApplicationError) ||
          (error.code !== 'conflict' && error.code !== 'not_found')
        )
          throw error;
      }
    }
  }
  async function retireSelfCheck(context: RequestContext) {
    const id = recordId(context, 'selfCheck');
    const row = await deps.storage.transaction(context, (tx) =>
      tx.get<DefaultSchedule>(collection, id),
    );
    if (!row) return;
    try {
      const schedule = row.value.scheduleId
        ? await deps.scheduler.get(context, row.value.scheduleId)
        : await deps.scheduler.findByOperationId(context, row.value.input.operationId);
      if (schedule?.state === 'active' || schedule?.state === 'paused')
        await deps.scheduler.cancel(context, schedule.scheduleId, schedule.version);
    } catch (error) {
      if (!(error instanceof ApplicationError) || error.code !== 'not_found') throw error;
    }
    await deps.storage.transaction(context, (tx) => tx.delete(collection, id));
  }
  return async (context: RequestContext, canCreate: boolean, canMaintain = false) => {
    const key = JSON.stringify([dataScopeKey(context.scope), context.principalId]);
    const existing = initialized.get(key);
    if (existing) return existing;
    const work = (async () => {
      await retireSelfCheck(context);
      const main = await deps.conversations.main(context);
      if (canMaintain) {
        await ensure(context, 'dataQuality', main.conversationId, true);
        await ensure(context, 'communicationReview', main.conversationId, true);
      }
      await ensure(context, 'welcome', main.conversationId, canCreate);
    })();
    initialized.set(key, work);
    try {
      await work;
    } catch (error) {
      initialized.delete(key);
      throw error;
    }
  };
}
