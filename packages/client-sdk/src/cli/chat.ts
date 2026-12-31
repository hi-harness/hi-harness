import { parseArgs } from 'node:util';
import {
  stripSidechatSystemText,
  type ChatMessage,
  type ChatSnapshot,
  type ConversationRun,
  type ConversationRunSummary,
  type RuntimeApproval,
  type RuntimeUserInputAnswers,
  type SteeringDelivery,
} from '@hi-harness/contracts';
import { clients, count, recordId, required, singleId, stringOption } from './common.js';
import { ask, interactive, select } from './prompt.js';

type Chat = ReturnType<typeof clients>['chat'];
export const conversationOptions = { goal: stringOption, conversation: stringOption };

export async function resolveConversation(
  chat: Chat,
  target: {
    goal?: string | undefined;
    conversation?: string | undefined;
    profile?: string | undefined;
  },
) {
  const { goal, conversation, profile } = target;
  if ([goal, conversation, profile].filter((value) => value !== undefined).length > 1)
    throw new Error('Use only one of --goal, --conversation or --profile');
  if (conversation !== undefined) return recordId(conversation, '--conversation');
  if (goal !== undefined)
    return (await chat.goalConversationInfo(recordId(goal, '--goal'))).conversationId;
  if (profile !== undefined)
    return (await chat.main(required(profile, '--profile'))).conversationId;
  return (await chat.mainConversation()).conversationId;
}

// A Goal report can be attached to the same Run as the reply shown in Main.
// Keep the user-facing output, never the inter-session message or event text.
export function isVisibleChatMessage(message: ChatMessage) {
  if (message.source) return message.source.kind === 'speak';
  if (message.role === 'user') return !message.origin || message.origin === 'human';
  return !message.origin || message.origin === 'agent' || !!message.userInputRequest;
}

export function visibleReplies(snapshot: ChatSnapshot, runId: string, steerId?: string) {
  // A direct run identifies its trigger even after it scrolls off the page.
  // A steer shares the run with earlier replies, so it needs a message boundary.
  const start = steerId ? snapshot.messages.findIndex((item) => item.id === steerId) + 1 : 0;
  if (steerId && !start) return [];
  return snapshot.messages.filter(
    (item, index) =>
      index >= start &&
      item.role === 'assistant' &&
      isVisibleChatMessage(item) &&
      !item.userInputRequest &&
      (item.source?.runId ?? item.runId) === runId &&
      item.text.trim(),
  );
}

export function chatSteering(delivery: SteeringDelivery | undefined) {
  if (!delivery) return undefined;
  const {
    runId,
    receipt: { status, disposition },
  } = delivery;
  return { runId, receipt: { status, disposition } };
}

function runInfo({
  runId,
  status,
  trigger,
  startedAt,
  endedAt,
}: ConversationRun | ConversationRunSummary) {
  return {
    runId,
    status,
    trigger: {
      kind: trigger.kind,
      messageId: trigger.kind === 'human' ? trigger.messageId : undefined,
    },
    startedAt,
    endedAt,
  };
}

export async function chatHistory(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { ...conversationOptions, limit: stringOption, before: stringOption },
  });
  const limit = count(values.limit ?? '20', '--limit', 1, 200);
  const before =
    values.before === undefined
      ? undefined
      : count(values.before, '--before', 1, Number.MAX_SAFE_INTEGER);
  const { chat } = clients({ includeEvents: false });
  const conversationId = await resolveConversation(chat, values);
  const page = await chat.get(conversationId, limit, {
    paged: true,
    source: 'conversation',
    ...(before !== undefined && { beforeSeq: before }),
  });
  const runs = (page.runs ?? []).map((run) => ({
    ...runInfo(run),
    toolCalls: run.toolCalls,
    failedToolCalls: run.failedToolCalls,
  }));
  const statuses = new Map(runs.map((run) => [run.runId, run.status]));
  const triggers = new Map<string, string>();
  for (const run of runs) {
    if (run.trigger.messageId) triggers.set(run.trigger.messageId, run.runId);
  }
  const items = page.messages.filter(isVisibleChatMessage).flatMap((message) => {
    const text = page.purpose === 'history' ? stripSidechatSystemText(message.text) : message.text;
    if (!text && text !== message.text) return [];
    const trigger = triggers.get(message.id);
    const steering = trigger ? undefined : chatSteering(message.steering);
    const runId = message.source?.runId ?? trigger ?? message.runId ?? steering?.runId;
    return [
      {
        messageId: message.id,
        requestId: message.clientMessageId,
        role: message.role,
        text,
        createdAt: message.createdAt,
        runId,
        runStatus: runId ? statuses.get(runId) : undefined,
        steering,
      },
    ];
  });
  // The cursor covers physical rows, including pages made up of hidden messages.
  return {
    conversationId,
    items,
    runs,
    nextBefore: page.hasEarlier ? page.messageWindow?.firstSeq : undefined,
  };
}

export async function chatRun(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: conversationOptions,
    allowPositionals: true,
  });
  const runId = singleId(positionals, 'RUN_ID');
  const { chat } = clients();
  const conversationId = await resolveConversation(chat, values);
  const run = await chat.run(conversationId, runId);
  return {
    conversationId,
    ...runInfo(run),
    failureReason: run.failureReason,
    steps: chatRunSteps(run),
  };
}

export function chatRunSteps(run: ConversationRun) {
  const unresolved = ['starting', 'running', 'awaiting_approval'].includes(run.status)
    ? 'pending'
    : 'unknown';
  // Tool inputs, results and prompt text can contain private data.
  const steps = new Map<string, { callId: string; name: string; status: string }>();
  for (const message of run.messages) {
    for (const part of message.content) {
      if (part.type !== 'tool_call' && part.type !== 'tool_result') continue;
      const { callId, name } = part;
      const status = part.type === 'tool_call' ? unresolved : part.isError ? 'failed' : 'succeeded';
      steps.set(callId, { callId, name: steps.get(callId)?.name ?? name, status });
    }
  }
  return [...steps.values()];
}

function pending(snapshot: ChatSnapshot) {
  const { conversationId, runId, status } = snapshot;
  const approvals = new Map<string, RuntimeApproval>();
  if (runId && status === 'awaiting_approval') {
    for (const entry of snapshot.events) {
      if (entry.runId !== runId) continue;
      const { event } = entry;
      if (event.type === 'approval_required') approvals.set(event.approvalRef, event.request);
      if (event.type === 'approval_resolved') approvals.delete(event.approvalRef);
    }
  }
  const inputs = runId
    ? (snapshot.userInputRequests?.filter((item) => item.runId === runId) ?? [])
    : [];
  return { conversationId, runId, status, approvals: [...approvals.values()], inputs };
}

export async function chatPending(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { ...conversationOptions, respond: { type: 'boolean' } },
  });
  if (values.respond && !interactive())
    throw new Error('--respond requires an interactive terminal');
  const { chat } = clients();
  const id = await resolveConversation(chat, values);
  const read = async () => pending(await chat.get(id, 1));
  const current = await read();
  const { runId, approvals, inputs } = current;
  if (!values.respond || !runId || (!approvals.length && !inputs.length)) return current;

  const requests = [...approvals, ...inputs];
  const item =
    requests.length === 1
      ? requests[0]!
      : await select('Pending requests', requests, (request) =>
          'questions' in request
            ? request.questions.map((q) => q.header).join(', ')
            : request.kind + ' ' + request.id,
        );
  // Another client can resolve a prompt while this terminal is waiting.
  async function ensureCurrent() {
    const latest = await read();
    const pendingItems = 'questions' in item ? latest.inputs : latest.approvals;
    if (latest.runId !== runId || !pendingItems.some((entry) => entry.id === item.id))
      throw new Error('The pending request changed. Run hh chat pending again.');
  }

  if (!('questions' in item)) {
    const decision = await select(
      'Review ' + item.kind + ' (' + item.scope + ')\n' + JSON.stringify(item.details, null, 2),
      ['allow', 'deny', 'cancel'] as const,
      (value) => (value === 'allow' ? 'Allow once' : value),
    );
    if (decision === 'cancel') return current;
    await ensureCurrent();
    await chat.respondApproval(id, item.id, decision, runId);
    return { conversationId: id, runId, approvalId: item.id, decision };
  }

  const answers: RuntimeUserInputAnswers = Object.create(null);
  for (const question of item.questions) {
    const label = [question.header, question.question].filter(Boolean).join('\n');
    const options = question.options ?? [];
    let value: string;
    if (options.length) {
      const choice = await select(label, [...options, undefined], (option) =>
        option ? option.label + ' — ' + option.description : 'Other / skip',
      );
      value = choice?.label ?? (await ask('Answer (blank to skip):'));
    } else {
      value = await ask(label + ' (blank to skip):');
    }
    answers[question.id] = { answers: value ? [value] : [] };
  }
  await ensureCurrent();
  const result = await chat.respondUserInput(id, runId, item.id, answers);
  const reply = result.messages.find(
    (message) =>
      message.userInputReply?.runId === runId && message.userInputReply.requestId === item.id,
  )?.userInputReply;
  if (reply?.receipt.status !== 'accepted')
    throw new Error('Answer delivery unconfirmed. Check hh chat pending before retrying.');
  return { conversationId: id, runId, requestId: item.id, status: reply.receipt.status };
}
