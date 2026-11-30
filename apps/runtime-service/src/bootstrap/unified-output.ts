import { z } from 'zod';
import {
  ApplicationError,
  outputReviewCategories,
  type OutputGateObserver,
  goalContactDenial,
  type JsonValue,
  type OutputReviewModel,
  type OutputReviewModelOption,
  type RequestContext,
} from '@hh/contracts';
import { createOutputService, builtinOutputDeclarations } from '@hh/notifications';
import { deliverCard, presentArtifactsInput } from '@hh/tools';
import { createPromptService } from '@hh/prompts';
import type { ConversationService } from '@hh/conversations';
import type { SqliteStorageHandle } from '@hh/storage';
import type { ConfiguredRuntimeHost } from '@hh/runtime';
import type { SchedulerService } from '@hh/scheduler';
import { artifactItems } from './artifacts.js';

const reviewPromptVersion = '1.3.1';
const verdict = z.object({
  decision: z.enum(['inapp', 'digest', 'now', 'suppress']),
  reason: z.string().min(1).max(240),
  category: z.enum(outputReviewCategories).catch('other'),
});
export function createUnifiedOutput(options: {
  onOutputGate?: OutputGateObserver;
  storage: SqliteStorageHandle;
  conversations: ConversationService;
  runtimes: ConfiguredRuntimeHost;
  scheduler(): SchedulerService | undefined;
  channels?: (
    context: import('@hh/contracts').RequestContext,
  ) => Promise<import('@hh/contracts').OutputChannel[]>;
  reviewModelPriority?: readonly string[];
  models?: ReturnType<typeof import('@hh/runtime').createRuntimeModelSettings>;
}) {
  const { storage, conversations, runtimes } = options;
  const priority = [...(options.reviewModelPriority ?? []), 'deepseek-flash', 'gpt-6-luna'];
  async function catalog(context: RequestContext, profileId?: string, automatic = false) {
    const sources = options.models?.inferenceModelCatalogs(context) ?? [];
    if (profileId)
      sources.push(
        runtimes.nativeInferenceModels(context, profileId).then((models) => [...models]),
      );
    // Leave time for inference when catalog discovery shares the 15-second review deadline.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = automatic
      ? new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('catalog_timeout')), 2500);
        })
      : undefined;
    const results = await Promise.allSettled(
      sources.map((source) => (timeout ? Promise.race([source, timeout]) : source)),
    ).finally(() => clearTimeout(timer));
    const choices: OutputReviewModelOption[] = [];
    let incomplete = false;
    for (const result of results) {
      if (result.status === 'rejected') {
        incomplete = true;
        continue;
      }
      for (const m of result.value) {
        if (m.available === false) continue;
        let selection: OutputReviewModel;
        if (m.configurationId) selection = { model: m.id, configurationId: m.configurationId };
        else if (m.accountProviderId)
          selection = { model: m.id, accountProviderId: m.accountProviderId };
        else if (profileId)
          selection = { model: m.id, profileId, ...(m.provider ? { provider: m.provider } : {}) };
        else continue;
        choices.push({
          selection,
          label: [m.name, m.sourceName ?? ('profileId' in selection ? profileId : undefined)]
            .filter(Boolean)
            .join(' · '),
        });
      }
    }
    return { options: choices, incomplete };
  }
  const outputs = createOutputService({
    ...(options.onOutputGate && { onOutputGate: options.onOutputGate }),
    async reviewModels(context) {
      return catalog(context, (await conversations.main(context)).runtimeProfileId);
    },
    storage,
    ...(options.channels ? { channels: options.channels } : {}),
    async resolve(context, input, origin) {
      const conversation = await conversations.get(context, origin.conversationId);
      if (
        input.content.type === 'text' &&
        input.content.purpose &&
        (conversation.purpose ?? 'main') !== 'main'
      )
        return { direct: false, valid: false, reason: 'proposal_requires_main', evidence: null };
      if (origin.freshBackground)
        return { direct: false, valid: false, reason: 'isolated_output', evidence: null };
      const denial = goalContactDenial(conversation.purpose === 'goal', origin.trigger);
      if (denial && input.content.type !== 'external' && !origin.replyToRunId)
        return {
          direct: false,
          valid: false,
          reason: denial,
          denialCode: 'goal_background_contact',
          evidence: null,
        };
      if (origin.replyToRunId && conversation.goalId) {
        const goal = await storage.goals.get(context.scope, conversation.goalId);
        if (!goal || goal.state !== 'active')
          return { direct: false, valid: false, reason: 'goal_inactive', evidence: null };
      }
      let direct = origin.trigger?.kind === 'human';
      if (origin.replyToRunId) {
        const original = await conversations.getRecordedRun(
          context,
          origin.conversationId,
          origin.replyToRunId,
        );
        direct ||= original?.trigger.kind === 'human';
      }
      let goalId = conversation.goalId;
      let obligationKey: string | undefined;
      let evidence: JsonValue = { trigger: (origin.trigger as unknown as JsonValue) ?? null };
      if (input.itemRef) {
        const item = input.itemRef;
        if (item.type === 'task') {
          const task = await storage.tasks.get(context.scope, item.id);
          if (
            !task ||
            (task.goalId
              ? (await storage.goals.get(context.scope, task.goalId))?.ownerPrincipalId !==
                context.principalId
              : !(await conversations.get(context, task.conversationId!)))
          )
            return { direct, valid: false, reason: 'item_not_found', evidence: null };
          if (!direct && task.state === 'closed')
            return { direct, valid: false, reason: 'task_resolved', evidence: null };
          goalId = task.goalId ?? goalId;
          evidence = task as unknown as JsonValue;
          // A saved confirmation is a trusted reason to contact the user, never an approval itself.
          if (!direct && task.state === 'awaiting_confirmation') {
            direct = true;
            obligationKey = task.confirmation?.confirmationId;
          }
        } else if (item.type === 'goal') {
          const goal = await storage.goals.get(context.scope, item.id);
          if (!goal || goal.ownerPrincipalId !== context.principalId)
            return { direct, valid: false, reason: 'item_not_found', evidence: null };
          goalId = goal.goalId;
          evidence = goal as unknown as JsonValue;
        } else {
          const event = await storage.transaction(context, (tx) =>
            tx.get<import('@hh/contracts').EventRecord>('events', item.id),
          );
          if (!event) return { direct, valid: false, reason: 'item_not_found', evidence: null };
          evidence = event.value.received.event as unknown as JsonValue;
        }
      }
      return {
        direct,
        valid: true,
        evidence,
        ...(goalId ? { goalId } : {}),
        ...(obligationKey ? { obligationKey } : {}),
      };
    },
    messages: (context, query) => conversations.outputMessages(context, query),
    async review(context, input) {
      let mainProfileId: string | undefined;
      let { reviewModel: selected } = await outputs.settings(context);
      if (!selected) {
        const main = await conversations.main(context);
        const profileId = main.runtimeProfileId;
        mainProfileId = profileId;
        const { options: choices } = await catalog(context, profileId, true);
        for (const id of priority) {
          const match = choices.find(({ selection }) => selection.model.split('/').at(-1) === id);
          if (match) {
            selected = match.selection;
            break;
          }
        }
        if (!selected) {
          const model = main.runtimeModel;
          if (model?.configurationId)
            selected = { model: model.id, configurationId: model.configurationId };
          else if (model?.accountProviderId)
            selected = { model: model.id, accountProviderId: model.accountProviderId };
          else if (profileId && model)
            selected = {
              model: model.id,
              profileId,
              ...(model.provider ? { provider: model.provider } : {}),
            };
        }
      }
      if (!selected && !mainProfileId)
        throw new ApplicationError('unavailable', 'Output reviewer model is not selected');
      const target = selected;
      async function infer(excerpts?: Awaited<ReturnType<typeof input.expand>>) {
        const prompt = await createPromptService().render({
          id: 'output.review',
          version: reviewPromptVersion,
          variables: {
            evidence: JSON.stringify({
              candidate:
                input.candidate.content.type === 'text'
                  ? input.candidate
                  : { ...input.candidate, content: { type: input.candidate.content.type } },
              messages: input.messages,
              ...(excerpts ? { excerpts } : {}),
              device: input.device ?? 'unknown',
              facts: JSON.stringify(input.facts).slice(0, 6000),
              previous: input.previous.map((p) => ({
                changeSummary: p.changeSummary?.slice(0, 240),
                text: p.content.type === 'text' ? p.content.text.slice(0, 480) : p.content.type,
              })),
            }),
          },
        });
        const common = {
          prompt: prompt.text,
          maxOutputTokens: 500,
          signal: input.signal,
          namespace: 'output-review',
        };
        input.signal.throwIfAborted();
        if (!target)
          return JSON.parse(await runtimes.complete(context, mainProfileId, common)) as unknown;
        if (!('profileId' in target) && !options.models)
          throw new ApplicationError('unavailable', 'Output reviewer model settings unavailable');
        const text =
          'profileId' in target
            ? await runtimes.complete(context, target.profileId, {
                ...common,
                model: target.model,
                ...(target.provider ? { provider: target.provider } : {}),
              })
            : await options.models!.complete(context, { ...common, ...target });
        return JSON.parse(text) as unknown;
      }
      const initial = await infer();
      const more = z
        .strictObject({ readMessageIds: z.array(z.string().min(1).max(160)).min(1).max(2) })
        .safeParse(initial);
      let answer = initial;
      if (more.success) {
        const excerpts = await input.expand(more.data.readMessageIds);
        input.signal.throwIfAborted();
        answer = await infer(excerpts);
      }
      return {
        ...verdict.parse(answer),
        promptVersion: reviewPromptVersion,
        ...(target?.model && { model: target.model }),
      };
    },
    async feedback(context, origin, result) {
      const {
        output: _output,
        candidate: _candidate,
        expression: _expression,
        context: _context,
        ...receipt
      } = result;
      await conversations.deliver(context, {
        conversationId: origin.conversationId,
        clientMessageId: `output-receipt:${result.requestId}:${result.version}`,
        sourceRef: `output-receipt:${result.requestId}`,
        displayText: '',
        wake: 'next',
        steer: false,
        trigger: {
          kind: 'platform',
          sourceId: result.requestId,
          summary: 'Output delivery receipt',
        },
        text: (
          await createPromptService().render({
            id: 'output.receipt',
            version: '1.0.0',
            variables: { receipt: JSON.stringify(receipt) },
          })
        ).text,
      });
    },
    async describe(context, origin) {
      const view = await conversations.get(context, origin.conversationId);
      return {
        title: view.title,
        ...(view.purpose ? { purpose: view.purpose } : {}),
        ...(view.goalId ? { goalId: view.goalId } : {}),
      };
    },
    changed: (context, origin) =>
      conversations.notifyRunUpdated(context, origin.conversationId, origin.runId),
    schedule(context, key, at, callback) {
      const scheduler = options.scheduler();
      if (!scheduler) throw new ApplicationError('unavailable', 'Output scheduling unavailable');
      scheduler.clock.schedule(context, key, Date.parse(at), callback);
    },
    cancel(context, key) {
      options.scheduler()?.clock.cancel(context, key);
    },
    onError: () =>
      console.warn('Output processing failed; persisted request retained for reconciliation'),
  });
  for (const declaration of builtinOutputDeclarations)
    outputs.register({
      declaration,
      async authorize(_context, _origin, input) {
        return declaration.channelId === 'conversation' && input.content.type !== 'external';
      },
      async deliver(context, input, call) {
        if (declaration.channelId !== 'conversation')
          throw new ApplicationError(
            'conflict',
            'Desktop delivery requires an authenticated client claim',
          );
        const { content } = input;
        if (content.type === 'text') {
          const message = await conversations.appendExternalMessage(context, {
            conversationId: call.origin.conversationId,
            messageKey: call.deliveryId,
            text: content.text,
            sourceRef: `speak:${call.origin.conversationId}:${call.origin.runId}`,
          });
          return { state: 'written', messageId: message.messageId };
        }
        if (content.type === 'artifacts') {
          const value = presentArtifactsInput.parse(content.data);
          const artifacts = await conversations.presentArtifacts(
            context,
            { artifacts: artifactItems(value) },
            { origin: call.origin, callId: call.callId },
          );
          return { state: 'written', output: { artifacts } as unknown as JsonValue };
        }
        if (content.type === 'questionnaire' || content.type === 'form')
          return deliverCard(content.type, content.data, call);
        throw new ApplicationError('invalid_request', 'Unsupported conversation output');
      },
    });
  return outputs;
}
