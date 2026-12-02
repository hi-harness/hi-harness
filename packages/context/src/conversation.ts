import { observePreparation, observePreparationSync } from '@hh/observability';
import { trace, SpanStatusCode, type Span } from '@opentelemetry/api';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { eventIdFromRequestId } from '@hh/contracts/event-id';
import { prepareAgentWorkspace, readLocalConfigText, readOptionalTextFile } from '@hh/fs';
import { createPromptService } from '@hh/prompts';
import { enabledSkills, type Skill } from '@hh/skills';
import { ensureMemory, isCurrentAgentDefault, memoryFiles, memoryMaxChars } from './memory.js';
import { readEnterpriseContext } from './enterprise-context.js';
import { restoredHistory, restoredHistoryMaxChars, writeTranscript } from './transcript.js';
import { goalEditNotice } from './goal-edit-notice.js';
import {
  goalContextSnapshot,
  renderGoalChanges,
  renderGoalContext,
  workerLabel,
} from './goal-text.js';
import {
  compareTasksForDisplay,
  mainTaskOwnLimit,
  prepareTaskDisplay,
  taskTimeText,
} from './task-view.js';
import {
  dataScopeKey,
  hostTimezone,
  type AgentDefinition,
  type GoalContext,
  type Task,
  humanTaskLimits,
  type GoalContextSnapshot,
  type DecidedEventsBatch,
  type ContextPack,
  type ConversationRun,
  type ConversationView,
  type MessageView,
  type RequestContext,
  type RunTrigger,
} from '@hh/contracts';

export function goalEventMaterial(batch: DecidedEventsBatch): string {
  return JSON.stringify(
    batch.events.map(({ event }) => ({
      eventId: eventIdFromRequestId(event.request_id),
      body: event.body,
    })),
  );
}

/** Compiles product history only. No native private reasoning is reused on handoff. */
async function observeAction<T>(
  name: string,
  action: () => Promise<T>,
  counts?: Readonly<Record<string, number>>,
): Promise<T> {
  let span: Span | undefined;
  try {
    span = trace.getTracer('@hh/context').startSpan('conversation.context.' + name);
  } catch {
    /* Observation is optional. */
  }
  try {
    return await observePreparation(name, action, counts);
  } catch (error) {
    try {
      span?.setStatus({ code: SpanStatusCode.ERROR });
    } catch {}
    throw error;
  } finally {
    try {
      span?.end();
    } catch {}
  }
}

export async function compileConversationContext(
  context: RequestContext,
  input: {
    conversation: ConversationView;
    trigger: MessageView;
    /** Trusted queue metadata; external message text cannot select its own source. */
    runTrigger?: RunTrigger;
    inputTrigger?: RunTrigger;
    activeRequest?: string;
    continuationOnly?: true;
    truncatedHistory?: true;
    messages: readonly MessageView[];
    /** This Run's current native context already received the short steering notice. */
    steeringNoticeSent?: boolean;
    agentDefinition?: AgentDefinition;
    /** Trusted runtime-selected skill source. */
    additionalSkillWorkspace?: string;
    goalContext?: GoalContext;
    goalProgressReminder?: boolean;
    activeGoals?: readonly { goalId: string; title: string; description: string }[];
    /** Main session only: this conversation's open Tasks, conversation-owned human Tasks, and Goals with due Tasks. */
    taskBoard?: {
      own: readonly Task[];
      human: readonly Task[];
      goalDue?: readonly { goalId: string; title: string; human: number; agent: number }[];
    };
    sourceGoals?: readonly { goalId: string; title: string }[];
    previousGoalContextSnapshot?: GoalContextSnapshot;
    previousContextSnapshot?: ContextPack['contextSnapshot'];
    previousMemoryContext?: readonly string[];
    /** Who the user is (name, team), resolved by the host. Empty or absent leaves the section out. */
    userIdentity?: string;
    /** Local raw and generated memory recalled for this turn by the Runtime Service. */
    memoryRecall?: string;
    /** Trusted rules selected for the current user request only. */
    scopedPreferences?: readonly string[];
    eventBatch?: DecidedEventsBatch;
    runs?: readonly ConversationRun[];
    /** Storage revisions in the same order as runs, used to reuse the archived prefix. */
    runRevisions?: readonly number[];
    /** Messages up to acceptedThroughSeq were already given to the bound native session. */
    binding?: { acceptedThroughSeq: number };
  },
): Promise<ContextPack> {
  const { activeGoals: activeGoalList, taskBoard: board, eventBatch } = input;
  const agent = input.agentDefinition;
  if (agent && dataScopeKey(agent.scope) !== dataScopeKey(context.scope))
    throw new Error('agent_scope_mismatch');
  const goalSnapshot = input.goalContext ? goalContextSnapshot(input.goalContext) : undefined;
  const timezone = hostTimezone();
  const now = Date.now();
  const previousGoal = input.previousGoalContextSnapshot;
  const goalChanges =
    goalSnapshot && previousGoal?.goalId === goalSnapshot.goalId
      ? renderGoalChanges(goalSnapshot, previousGoal, timezone)
      : undefined;
  const { queued, pendingHuman, historyMessages } = observePreparationSync(
    'compile.select_messages',
    () => {
      const earlier = input.messages.filter(
        (m) =>
          m.messageId !== input.trigger.messageId &&
          (!m.steering || m.steering.receipt.status === 'accepted'),
      );
      // Held source deliveries join the next loop; queued triggers are excluded by the caller.
      const queued = earlier.filter(
        (m) =>
          !m.steering &&
          (m.origin ||
            ['event:', 'goal:', 'session:'].some((prefix) => m.sourceRef?.startsWith(prefix))) &&
          m.seq > (input.binding?.acceptedThroughSeq ?? 0),
      );
      const pendingHuman = input.binding
        ? earlier.filter(
            (m) =>
              !m.steering &&
              messageSource(m) === 'human' &&
              m.seq > input.binding!.acceptedThroughSeq,
          )
        : [];
      const pendingIds = new Set([...queued, ...pendingHuman].map((m) => m.messageId));
      const historyMessages = earlier.filter((m) => !pendingIds.has(m.messageId));
      return { queued, pendingHuman, historyMessages };
    },
    {
      messages: input.messages.length,
      runs: input.runs?.length ?? 0,
      goals: activeGoalList?.length ?? 0,
      ownTasks: board?.own.length ?? 0,
      humanTasks: board?.human.length ?? 0,
      events: eventBatch?.events.length ?? 0,
    },
  );
  const name = agent?.name ?? 'hi bot';
  const workspace = agent?.workspace ?? '未配置';
  // The main chat carries hi bot's persona and user memory; Goal sessions use their own template.
  const main = input.conversation.purpose !== 'goal';
  const memory = async (file: 'agent' | 'user') =>
    (agent ? (await ensureMemory(agent, file)).slice(0, memoryMaxChars).trim() : '') ||
    '（未填写）';
  const userIdentitySection = input.userIdentity?.trim()
    ? `#### 用户身份（宿主提供）\n\n${input.userIdentity.trim()}`
    : undefined;
  const promptRef = main
    ? { id: 'conversation.main', version: '1.8.0' }
    : { id: 'conversation.goal', version: '1.6.0' };
  const hostReminder = (sections: readonly (string | undefined)[]) => {
    // Reserved framing in source material is literal text, never another host envelope.
    const text = reminderLiteral(sections.filter(Boolean).join('\n\n'));
    return text ? `<system-reminder>\n${text}\n</system-reminder>` : undefined;
  };
  const memoryRecall = input.memoryRecall?.trim() || undefined;
  const scopedKey = '本轮场景偏好';
  const scopedRules = input.scopedPreferences ?? [];
  const scopedUpdate =
    scopedRules.length || input.previousContextSnapshot?.[scopedKey]
      ? [
          '<current_scoped_preferences>',
          '以下规则替换会话先前收到的场景偏好，只用于本轮。本轮明确要求优先，匹配的场景偏好次之，通用偏好最后。',
          scopedRules.length
            ? JSON.stringify(scopedRules).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
            : '本轮无匹配的场景偏好。',
          '</current_scoped_preferences>',
        ].join('\n')
      : undefined;
  const [snapshot, turnContext, activeGoals] = await Promise.all([
    compileSnapshot(),
    compileTurn(),
    main && activeGoalList
      ? observeAction('compile.active_goals', () =>
          createPromptService().render({
            id: 'conversation.active-goals',
            version: '1.0.0',
            variables: {
              goals: activeGoalList.length
                ? activeGoalList
                    .map((goal) => {
                      const description = Array.from(
                        [goal.title, goal.description].join(' — ').replace(/\s+/g, ' '),
                      );
                      return `- ${goal.goalId}：${description.slice(0, 200).join('')}${description.length > 200 ? '…（已截断）' : ''}`;
                    })
                    .join('\n')
                : '暂无 active 目标。',
            },
          }),
        )
      : undefined,
  ]);
  const {
    prompt,
    skillList,
    enterpriseContext,
    taskBoard,
    contextSnapshot,
    personaReminder,
    memoryReminder,
    reminder,
  } = snapshot;
  const {
    goalPrompt,
    progressReminder,
    goalContinuation,
    messageReminder,
    pendingHumanInputs,
    message,

    eventMaterial,
    turn,
  } = turnContext;
  const userProfile = contextSnapshot['USER.md'];
  const userProfileUpdate =
    userProfile !== undefined && userProfile !== input.previousContextSnapshot?.['USER.md']
      ? `<current_user_profile>\n${userProfile.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') || '（已清空）'}\n</current_user_profile>\n以上为当前用户画像，替换会话曾收到的旧画像。当前用户请求和宿主权限优先。`
      : undefined;
  return observePreparationSync<ContextPack>('compile.assemble_pack', () => ({
    scope: { ...context.scope },
    contextId: randomUUID(),
    owner: { kind: 'conversation', conversationId: input.conversation.conversationId },
    checkpointVersion: 0,
    ...(enterpriseContext
      ? {
          systemContext: `<enterprise>\n${enterpriseContext.replaceAll('<', '&lt;').replaceAll('>', '&gt;')}\n</enterprise>`,
        }
      : {}),
    promptRef,
    // Stable text first so new sessions share a cache prefix; per-Goal, per-event and per-turn text last.
    instruction: [
      `<system-reminder>\n${prompt.text.trim()}\n</system-reminder>`,
      skillList ? `<system-reminder>\n${skillList.trim()}\n</system-reminder>` : undefined,
      activeGoals?.text,
      taskBoard ? `<system-reminder>\n${taskBoard.trim()}\n</system-reminder>` : undefined,
      goalPrompt ? `<system-reminder>\n${goalPrompt.text}\n</system-reminder>` : undefined,
      progressReminder
        ? `<system-reminder>\n${progressReminder.text.trim()}\n</system-reminder>`
        : undefined,
      turn.text,
    ]
      .filter(Boolean)
      .join('\n\n'),
    // Memory changes are sent as a reminder, so they are not part of the session fingerprint.
    continuationKey: createHash('sha256')
      .update(JSON.stringify([promptRef, workspace]))
      .digest('hex'),
    continuation: [
      hostReminder([
        goalContinuation,
        progressReminder?.text.trim(),
        eventMaterial,
        reminder?.text.trim(),
        personaReminder?.text.trim(),
        memoryReminder?.text.trim(),
        userProfileUpdate,
        scopedUpdate,
        memoryRecall,
        messageReminder,
      ]),
      ...pendingHumanInputs,
      message,
    ]
      .filter(Boolean)
      .join('\n\n'),
    ...(userProfileUpdate ? { userProfileUpdate } : {}),
    contextSnapshot,
    sourceRefs: [
      ...input.messages.map((m) => m.messageId),
      ...new Set(eventBatch?.events.map(({ event }) => event.request_id) ?? []),
    ],
    inputVersions: {
      throughSeq: Math.max(
        input.trigger.seq,
        ...queued.map((m) => m.seq),
        ...pendingHuman.map((m) => m.seq),
      ),
    },
    tokenBudget: 16_000,
    ...(goalSnapshot ? { goalContextSnapshot: goalSnapshot } : {}),
    ...(agent ? { agentDefinition: structuredClone(agent) } : {}),
  }));
  async function compileTurn() {
    const [messageContext, history, eventPrompt] = await Promise.all([
      compileMessage(),
      input.continuationOnly ? '' : restoreHistory(),
      eventBatch
        ? observeAction('compile.event_material', () =>
            createPromptService().render({
              id: 'conversation.events',
              version: '1.1.0',
              variables: {
                events: main ? JSON.stringify(eventBatch) : goalEventMaterial(eventBatch),
              },
            }),
          )
        : undefined,
    ]);
    const { queuedPrompt, messageReminder, pendingHumanInputs, message } = messageContext;
    const eventMaterial = observePreparationSync('compile.join_event_material', () =>
      [eventPrompt?.text, queuedPrompt?.text].filter(Boolean).join('\n\n'),
    );
    const turn = await observeAction('compile.turn_prompt', () =>
      createPromptService().render({
        id: 'conversation.turn',
        version: '1.1.0',
        variables: {
          history: reminderLiteral(history),
          message: [
            hostReminder([eventMaterial, scopedUpdate, memoryRecall, messageReminder]),
            ...pendingHumanInputs,
            message,
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
      }),
    );
    return { ...messageContext, eventMaterial, turn };
  }
  async function compileSnapshot() {
    const [workspaceContext, taskBoard] = await Promise.all([
      compileWorkspace(),
      renderTaskBoard(),
    ]);
    const { agentMemory, userMemory, soul, skillList } = workspaceContext;
    const { contextSnapshot, previous, changes, changedFiles, changedPersonaPath } =
      observePreparationSync('compile.snapshot_diff', () => {
        const contextSnapshot: Record<string, string> = {
          用户身份: input.userIdentity?.trim() ?? '',
          ...(agent
            ? {
                当前助手名称: name,
                'USER.md': userMemory,
                可用技能: skillList ?? '',
                ...(main ? { 'AGENT.md': agentMemory, Soul: soul ?? '' } : {}),
              }
            : {}),
          ...(taskBoard ? { 待办: taskBoard } : {}),
          ...(scopedRules.length ? { [scopedKey]: JSON.stringify(scopedRules) } : {}),
        };
        const previous = input.previousContextSnapshot;
        const memoryPaths: Record<string, string | undefined> = agent
          ? {
              'USER.md': join(agent.workspace, 'USER.md'),
              'AGENT.md': join(agent.workspace, 'AGENT.md'),
              Soul: agent.soulPath,
            }
          : {};
        const defaultPersonaChanged =
          main && previous?.['AGENT.md'] !== agentMemory && isCurrentAgentDefault(agentMemory);
        const changedPersonaPath =
          main &&
          previous &&
          previous['AGENT.md'] !== agentMemory &&
          agentMemory &&
          agentMemory !== '（未填写）' &&
          !defaultPersonaChanged
            ? memoryPaths['AGENT.md']
            : undefined;
        const changes = Object.entries(contextSnapshot)
          .filter(
            ([key, value]) =>
              (!previous || previous[key] !== value) &&
              (key !== '用户身份' || value || previous?.[key]),
          )
          .filter(([key]) =>
            key === 'AGENT.md'
              ? defaultPersonaChanged
              : key !== 'USER.md' && key !== 'Soul' && key !== scopedKey,
          )
          .map(([key, value]) => `## ${key}\n\n${value || '（已清空）'}`);
        const changedFiles = Object.entries(contextSnapshot)
          .filter(
            ([key, value]) =>
              ['USER.md', 'AGENT.md', 'Soul'].includes(key) &&
              (key !== 'AGENT.md' || (!defaultPersonaChanged && !changedPersonaPath)) &&
              (!previous || previous[key] !== value) &&
              (value || previous?.[key]),
          )
          .map(([key, value]) => {
            const status =
              !value || value === '（未填写）'
                ? '已清空或不再提供，不再沿用旧内容'
                : previous
                  ? '文件已变化'
                  : '当前记忆文件';
            return `- ${key}：${status}${memoryPaths[key] ? `；绝对路径：${memoryPaths[key]}` : ''}`;
          });
        return { contextSnapshot, previous, changes, changedFiles, changedPersonaPath };
      });
    const [personaReminder, memoryReminder, reminder] = await Promise.all([
      changedPersonaPath
        ? createPromptService().render({
            id: 'conversation.memory-files',
            version: '1.2.0',
            variables: { path: changedPersonaPath },
          })
        : undefined,
      changedFiles.length
        ? observeAction('compile.memory_reminder', () =>
            createPromptService().render({
              id: 'conversation.memory-files',
              version: '1.1.0',
              variables: { files: changedFiles.join('\n') },
            }),
          )
        : undefined,
      changes.length
        ? observeAction('compile.context_reminder', () =>
            createPromptService().render({
              id: 'conversation.context-updated',
              version: '1.2.1',
              variables: {
                reason: previous
                  ? '以下内容相对上次已发送快照发生变化，仅列出变化部分。'
                  : '缺少可靠的上下文差分基线，重新提供当前快照；不表示身份、助手名称或技能刚发生变化。',
                sections: changes.join('\n\n'),
              },
            }),
          )
        : undefined,
    ]);
    return {
      ...workspaceContext,
      taskBoard,
      contextSnapshot,
      personaReminder,
      memoryReminder,
      reminder,
    };
  }
  async function renderTaskBoard() {
    return main && board
      ? (
          await observeAction('compile.task_board', () =>
            createPromptService().render({
              id: 'conversation.task-board',
              version: '1.5.2',
              variables: {
                own_total: String(board.own.length),
                own_limit: String(mainTaskOwnLimit),
                own: (() => {
                  const shown = prepareTaskDisplay(board.own, now, timezone).visible.slice(
                    0,
                    mainTaskOwnLimit,
                  );
                  if (!shown.length) return '（无）';
                  const lines = shown.map(
                    ({ task }) =>
                      `- [${task.taskId}] ${task.title}（${workerLabel(task.worker)}，revision=${task.revision}）${taskTimeText(task, timezone)}`,
                  );
                  const rest = board.own.length - shown.length;
                  return [
                    ...lines,
                    ...(rest > 0 ? [`…另有 ${rest} 条，用 tasks_list 查看`] : []),
                  ].join('\n');
                })(),
                human_total: String(board.human.length),
                human_limit: String(humanTaskLimits.total),
                human: (() => {
                  const ordered = [...board.human].sort(compareTasksForDisplay);
                  const shown = ordered.slice(0, humanTaskLimits.total);
                  if (!shown.length) return '（无）';
                  const lines = shown.map((task) => `- ${task.title}`);
                  const rest = ordered.length - shown.length;
                  return [
                    ...lines,
                    ...(rest > 0 ? [`…另有 ${rest} 条，用 tasks_list 查看`] : []),
                  ].join('\n');
                })(),
                goal_due: board.goalDue?.length
                  ? board.goalDue
                      .map(
                        (goal) =>
                          `- Goal「${goal.title}」：${goal.human + goal.agent} 项临期（人类 ${goal.human} / Agent ${goal.agent}）`,
                      )
                      .join('\n')
                  : '（无）',
              },
            }),
          )
        ).text
      : undefined;
  }

  async function compileWorkspace() {
    const workspaceReady = agent
      ? observeAction('prepare_workspace', () => prepareAgentWorkspace(agent.workspace))
      : Promise.resolve();
    const soulReady = agent?.soulPath
      ? observeAction('read_soul', () => readLocalConfigText(agent.soulPath!, { maxBytes: 65_536 }))
      : '';
    const [[agentMemory, userMemory, soul, prompt], skillList, enterpriseContext] =
      await Promise.all([
        (async () => {
          const [soul, agentMemory, userMemory] = await Promise.all([
            soulReady,
            workspaceReady.then(() =>
              main ? observeAction('read_agent_memory', () => memory('agent')) : '',
            ),
            workspaceReady.then(() =>
              main
                ? observeAction('read_user_memory', () => memory('user'))
                : observeAction('read_goal_user_memory', () => goalUserMemory(agent)),
            ),
          ]);
          const userParts = [
            userIdentitySection,
            userMemory ? (main ? userMemory : `#### USER.md\n\n${userMemory}`) : undefined,
          ]
            .filter(Boolean)
            .join('\n\n');
          const userSection = main
            ? userParts
            : userParts
              ? `### 你对用户的了解\n\n${userParts}\n\n`
              : '';
          const prompt = await observeAction('render_conversation_prompt', () =>
            createPromptService().render({
              ...promptRef,
              variables: main
                ? {
                    name,
                    agent: agentMemory,
                    user: userSection,
                    pa_workspace: workspace,
                    soul: soul ? `### Soul\n${soul}` : '',
                  }
                : {
                    name,
                    user: userSection,
                    pa_workspace: workspace,
                  },
            }),
          );
          return [agentMemory, userMemory, soul, prompt] as const;
        })(),
        workspaceReady.then(async () => {
          const skills = agent
            ? await observeAction('read_enabled_skills', () =>
                enabledSkills(agent.workspace, input.additionalSkillWorkspace),
              )
            : [];
          return (await observeAction('render_skills', () => skillPrompt(skills)))?.text;
        }),
        workspaceReady.then(() =>
          agent ? observeAction('read_enterprise_context', () => readEnterpriseContext(agent)) : '',
        ),
      ]);
    return { agentMemory, userMemory, soul, prompt, skillList, enterpriseContext };
  }
  async function compileMessage() {
    const goalState = renderGoalState();
    const noticeText = async (message: MessageView) => {
      const { goalContinuation } = await goalState;
      const text = goalEditNotice(message, goalSnapshot, previousGoal, goalContinuation ?? '');
      // Only this trusted host notice owns an envelope in the stored message.
      // Never strip tags from user input or arbitrary event/session material.
      const opening = '<system-reminder>\n';
      const closing = '\n</system-reminder>';
      return message.origin === 'platform' &&
        message.sourceRef?.startsWith('user-goal-edit:') &&
        text.startsWith(opening) &&
        text.endsWith(closing)
        ? text.slice(opening.length, -closing.length)
        : text;
    };
    // The queue, not the wording of an event or its author, establishes who started this turn.
    const source = input.runTrigger?.kind ?? messageSource(input.trigger);
    const sourceGoalNames = new Map(input.sourceGoals?.map((goal) => [goal.goalId, goal.title]));
    const goalReport = async (message: MessageView) => {
      if (!message.sourceRef?.startsWith('goal:')) return noticeText(message);
      const goalId = message.sourceRef.split(':')[1];
      const title = goalId && sourceGoalNames.get(goalId);
      return (
        await createPromptService().render({
          id: 'conversation.goal-report',
          version: '1.2.0',
          variables: {
            source: `[Goal Session${title ? `「${title}」` : ''} · Goal ID: ${goalId || '未知'}]`,
            report: message.text,
          },
        })
      ).text;
    };
    const arrivingSource =
      input.inputTrigger ?? (!input.trigger.steering ? input.runTrigger : undefined);
    const sourceKind = arrivingSource?.kind ?? messageSource(input.trigger);
    const parts = input.trigger.sourceRef?.split(':') ?? [];
    const sourceConversationId =
      arrivingSource?.kind === 'session'
        ? arrivingSource.conversationId
        : parts[0] === 'goal'
          ? parts[2]
          : parts[0] === 'session'
            ? parts[1]
            : undefined;
    let sender: string;
    switch (sourceKind) {
      case 'human':
        sender = '用户本人';
        break;
      case 'event':
        sender = main
          ? `事件中心 · 批次 ID: ${arrivingSource?.kind === 'event' ? arrivingSource.sourceId : parts[1] || '未提供'}`
          : '事件中心';
        break;
      case 'session': {
        const title = parts[0] === 'goal' ? sourceGoalNames.get(parts[1]!) : undefined;
        if (parts[0] === 'goal')
          sender = `Goal Session${title ? `「${title}」` : ''} · Goal ID: ${parts[1] || '未提供'} · 会话 ID: ${sourceConversationId || '未提供'}`;
        else if (
          input.goalContext &&
          sourceConversationId === input.goalContext.goal.homeConversationId
        )
          sender = `Main Session · 会话 ID: ${sourceConversationId}`;
        else sender = `其他会话（类型未核验） · 会话 ID: ${sourceConversationId || '未提供'}`;
        break;
      }
      default:
        sender =
          parts[0] === 'user-goal-edit'
            ? '用户在目标页面直接操作（hi harness 状态通知）'
            : 'hi harness 系统后台输入（非用户本人）';
    }
    const recipient = input.goalContext
      ? `Goal Session「${input.goalContext.goal.title}」 · Goal ID: ${input.goalContext.goal.goalId} · 会话 ID: ${input.conversation.conversationId}`
      : `${input.conversation.purpose === 'goal' ? 'Goal Session' : 'Main Session'} · 会话 ID: ${input.conversation.conversationId}`;
    const [{ goalPrompt, progressReminder, goalContinuation }, inputLabel, incoming, queuedPrompt] =
      await Promise.all([
        goalState,
        input.trigger.steering
          ? observeAction('compile.input_label', () =>
              createPromptService().render({
                id: 'conversation.steer',
                version: '1.3.0',
                variables: {
                  run_label: source === 'human' ? '本轮：用户本人直接发起' : '本轮：非用户发起',
                  message_type:
                    sourceKind === 'human'
                      ? '用户补充'
                      : sourceKind === 'event'
                        ? '事件补充'
                        : sourceKind === 'session'
                          ? '会话执行要求追加'
                          : '后台补充',
                  sender,
                  recipient,
                  notice:
                    input.steeringNoticeSent !== true
                      ? '本条是当前 Run 的追加输入，请结合前文处理。'
                      : '',
                },
              }),
            )
          : observeAction('compile.input_label', () =>
              createPromptService().render({
                id: 'conversation.input-message',
                version: '1.2.0',
                variables: {
                  trigger_label: source === 'human' ? '本轮：用户本人直接发起' : '本轮：非用户发起',
                },
              }),
            ),
        sourceKind === 'human' || (!main && sourceKind === 'event' && eventBatch)
          ? undefined
          : parts[0] === 'session'
            ? `[${sender}]\n${input.trigger.text}`
            : observeAction('compile.incoming_message', () => goalReport(input.trigger)),
        (async () =>
          queued.length
            ? await observeAction(
                'compile.queued_messages',
                async () =>
                  createPromptService().render({
                    id: 'conversation.queued-events',
                    version: '1.3.0',
                    variables: {
                      events: (
                        await Promise.all(
                          queued.map(
                            async (m) =>
                              `[非用户消息]\n${
                                m.sourceRef?.startsWith('goal:')
                                  ? await goalReport(m)
                                  : m.sourceRef?.startsWith('session:')
                                    ? `[主聊已处理] ${m.text}`
                                    : await noticeText(m)
                              }`,
                          ),
                        )
                      ).join('\n\n'),
                    },
                  }),
                { queued: queued.length },
              )
            : undefined)(),
      ]);
    const messageReminder = [
      inputLabel.text.trim(),
      pendingHuman.length
        ? `另附用户本人消息 ${pendingHuman.length} 条，正文在提醒之后。`
        : undefined,
      incoming !== undefined
        ? `${input.trigger.steering ? '追加内容：\n' : ''}${incoming}`
        : undefined,
    ]
      .filter(Boolean)
      .join('\n\n');
    const pendingHumanInputs = pendingHuman.map((m) => `用户消息：\n${m.text}`);
    const message =
      sourceKind === 'human'
        ? `${input.trigger.steering ? '追加内容：\n' : ''}${input.trigger.text}`
        : '';
    return {
      goalPrompt,
      progressReminder,
      goalContinuation,
      messageReminder,
      pendingHumanInputs,
      message,
      queuedPrompt,
    };
  }
  async function renderGoalState() {
    const [goalPrompt, progressReminder, delta] = await Promise.all([
      input.goalContext
        ? createPromptService().render({
            id: 'goal.session',
            version: '1.2.0',
            variables: { goal: renderGoalContext(input.goalContext, { now, timezone }) },
          })
        : undefined,
      goalSnapshot && input.goalProgressReminder && !previousGoal && !input.trigger.steering
        ? createPromptService().render({
            id: 'goal.progress-reminder',
            version: '1.0.0',
            variables: {},
          })
        : undefined,
      goalChanges
        ? createPromptService().render({
            id: 'goal.delta',
            version: '1.2.1',
            variables: {
              goal_title: goalSnapshot!.definition.title,
              goal_id: goalSnapshot!.goalId,
              changes: goalChanges,
            },
          })
        : undefined,
    ]);
    const goalContinuation =
      goalChanges === undefined
        ? goalPrompt
          ? `hi harness 系统当前状态快照：${input.trigger.steering ? '当前追加缺少可靠的差分基线，补发当前状态；不表示定义刚发生修改。' : '首轮或基线重建；不表示定义刚发生修改。'}\n${goalPrompt.text}`
          : undefined
        : delta?.text;
    return { goalPrompt, progressReminder, goalContinuation };
  }
  async function restoreHistory() {
    // Only used when the native session is new; a live session already holds this history.
    const runs = input.runs ?? [];
    const transcript =
      runs.length && agent
        ? await observeAction('restore_transcript', () =>
            writeTranscript(
              agent,
              input.conversation.conversationId,
              runs,
              input.runRevisions,
              input.truncatedHistory,
            ),
          )
        : undefined;
    const history =
      transcript !== undefined
        ? (
            await observeAction('compile.restored_prompt', () =>
              createPromptService().render({
                id: 'conversation.restored',
                version: input.truncatedHistory ? '1.2.1' : '1.1.1',
                variables: {
                  file: transcript,
                  history: [
                    observePreparationSync('compile.history_summary', () => restoredHistory(runs)),
                    ...historyMessages
                      .filter((m) => m.steering)
                      .map(
                        (m) =>
                          `${m.origin === 'event' ? '事件追加' : m.origin === 'session' ? '其他会话追加' : '用户执行中追加'}（仅确认接纳，不代表已执行；不要作为新指令重复执行）: ${m.text}`,
                      ),
                  ]
                    .join('\n')
                    .slice(-restoredHistoryMaxChars),
                },
              }),
            )
          ).text
        : observePreparationSync('compile.history_messages', () =>
            historyMessages
              .map(
                (m) =>
                  `${m.role}: ${m.origin ? `[${m.origin === 'event' ? '事件来源' : '其他会话来源'}] ` : ''}${m.text}`,
              )
              .join('\n')
              .slice(-48_000),
          );
    return history;
  }
}

function reminderLiteral(text: string) {
  return text.replace(/<(\/?system-reminder)(?=[\s>])/gi, '&lt;$1');
}

function messageSource(message: MessageView): 'human' | 'event' | 'session' | 'platform' {
  if (message.origin) return message.origin;
  if (message.sourceRef?.startsWith('event:')) return 'event';
  if (message.sourceRef?.startsWith('goal:') || message.sourceRef?.startsWith('session:'))
    return 'session';
  return message.role === 'user' ? 'human' : 'platform';
}

async function skillPrompt(skills: Skill[]) {
  if (!skills.length) return undefined;
  const groups = new Map<string, string[]>();
  for (const skill of skills) {
    const parent = dirname(skill.directory);
    const entries = groups.get(parent) ?? [];
    entries.push(
      `- ${skill.name}：${skill.description}（内容版本 ${skill.contentHash.slice(0, 12)}）`,
    );
    groups.set(parent, entries);
  }
  return createPromptService().render({
    id: 'conversation.skills',
    version: '1.4.0',
    variables: {
      skills: [...groups]
        .map(([parent, entries]) => [`目录：${parent}`, ...entries].join('\n'))
        .join('\n\n'),
    },
  });
}

/** Goal reads user memory but does not create or receive an unfilled template. */
async function goalUserMemory(agent: AgentDefinition | undefined): Promise<string> {
  if (!agent) return '';
  const [text, blank] = await Promise.all([
    readOptionalTextFile(join(agent.workspace, memoryFiles.user)),
    createPromptService().render({ id: 'memory.user', version: '1.0.1', variables: {} }),
  ]);
  return text && text.trim() !== blank.text.trim() ? text.slice(0, memoryMaxChars).trim() : '';
}
