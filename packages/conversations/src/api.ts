import type {
  BackgroundRunPolicy,
  BackgroundRunTarget,
  ConversationChanges,
  ConversationStorageProgress,
  ConversationRunDetail,
  ConversationRun,
  ConversationSnapshot,
  ConversationView,
  MessageReceipt,
  MessageView,
  Page,
  RequestContext,
  SendMessageInput,
  TurnView,
  RuntimeModelSelection,
  RunTrigger,
  SaveConversationArtifactsInput,
  SavedConversationArtifact,
} from '@hh/contracts';
import type { ConversationRunUpdate } from './ports.js';

export interface ExternalMessageInput {
  conversationId: string;
  messageKey: string;
  text: string;
  sourceRef: string;
}
export interface DeliverMessageInput {
  /** Trusted Event receiver's admission token, revalidated atomically before enqueuing. */
  eventAdmission?: { runId: string | null };
  /** 仅控制聊天展示：省略显示 text，非空替换文案，空串隐藏无引用消息；模型仍使用 text。 */
  displayText?: string;
  eventReference?: import('@hh/contracts').MessageEventReference;
  references?: import('@hh/contracts').MessageReference[];
  quote?: import('@hh/contracts').MessageQuote;
  conversationId: string;
  clientMessageId: string;
  text: string;
  /** Only decides whether an idle conversation starts a loop. */
  wake: 'now' | 'next';
  /** Queue this delivery after the active turn when it needs its own trigger and reply. */
  steer?: false;
  trigger?: RunTrigger;
  sourceRef?: string;
  cardResponse?: import('@hh/contracts').CardResponse;
}
export type DeliveryReceipt = {
  message: MessageView;
  duplicate: boolean;
} & ({ status: 'queued'; turn: TurnView } | { status: 'held' | 'steering' });
export interface AttentionInput
  extends Pick<ConversationSnapshot, 'cursor' | 'conversations' | 'messages' | 'turns'> {
  runtimeRuns?: Pick<ConversationRunDetail, 'run' | 'events'>[];
}
export interface AttentionTurnReference {
  turnId: string;
  state: TurnView['state'];
  runId?: string;
  /** Last visible assistant output at the caller's cursor, identified by its physical message seq. */
  replySeq?: number;
}
export interface ConversationModelUpgrade {
  id: string;
  matches(model: RuntimeModelSelection): boolean;
}

export interface ConversationService {
  sidechatConversations(context: RequestContext): Promise<ConversationView[]>;
  setSidechatOrigin(
    context: RequestContext,
    conversationId: string,
    origin: 'hh' | 'external',
  ): Promise<void>;
  sidechatFolders(context: RequestContext): Promise<import('@hh/contracts').SidechatFolder[]>;
  manageSidechats(
    context: RequestContext,
    command: import('@hh/contracts').SidechatCommand,
  ): Promise<void>;
  outputMessages(
    context: RequestContext,
    query: import('@hh/contracts').OutputMessageQuery,
  ): Promise<import('@hh/contracts').OutputMessage[]>;
  getStorageVersion(context: RequestContext): Promise<{
    version: 'old' | 'new';
    eventQueueIndexesReady?: boolean;
    storageResumePending?: boolean;
  }>;
  setStorageVersion(
    context: RequestContext,
    version: 'old' | 'new' | 'auto',
    onProgress?: (progress: ConversationStorageProgress) => Promise<void> | void,
  ): Promise<{ version: 'old' | 'new' }>;
  /** Persist the product association without resuming or executing native context. */
  bindConversation(
    context: RequestContext,
    input: {
      profileId: string;
      nativeSessionId: string;
      nativeSessionVersion: string;
      title: string;
      conversationId?: string;
      cwd?: string;
    },
  ): Promise<ConversationView>;
  submitCard(
    context: RequestContext,
    input: import('@hh/contracts').CardResponse & { conversationId: string },
  ): Promise<DeliveryReceipt>;
  deliver(context: RequestContext, input: DeliverMessageInput): Promise<DeliveryReceipt>;
  /** Atomically returns/creates the unique main conversation of the selected Agent. */
  main(context: RequestContext): Promise<ConversationView>;
  goal(
    context: RequestContext,
    input: { goalId: string; title: string },
  ): Promise<ConversationView>;
  selectProfile(
    context: RequestContext,
    conversationId: string,
    profileId: string,
    model?: import('@hh/contracts').RuntimeModelSelection | null,
    permission?: import('@hh/contracts').RuntimePermission | null,
    sidechatDefault?: import('@hh/contracts').RuntimeModelSelection,
  ): Promise<void>;
  /** Compatibility entry: creates the main conversation only when absent; never a second one. */
  create(
    context: RequestContext,
    input: { clientConversationId: string; title: string; historyProfileId?: string },
  ): Promise<ConversationView>;
  /** One-time, trusted upgrade of saved model preferences under the existing Runtime profiles. */
  upgradeModels(
    context: RequestContext,
    upgrade: ConversationModelUpgrade,
    resolve: (profileId: string) => Promise<RuntimeModelSelection | undefined>,
  ): Promise<void>;
  list(context: RequestContext): Promise<ConversationView[]>;
  get(context: RequestContext, conversationId: string): Promise<ConversationView>;
  /** Append one atomic batch; every call creates new IDs, in input order. */
  saveArtifacts(
    context: RequestContext,
    conversationId: string,
    input: SaveConversationArtifactsInput,
  ): Promise<SavedConversationArtifact[]>;
  /** Internal trusted tool entry, deduplicated by Run/callId. */
  presentArtifacts(
    context: RequestContext,
    input: SaveConversationArtifactsInput,
    call: { origin: import('@hh/contracts').ToolOrigin; callId: string },
  ): Promise<SavedConversationArtifact[]>;
  listArtifacts(
    context: RequestContext,
    conversationId: string,
  ): Promise<import('@hh/contracts').ConversationArtifact[]>;
  previewArtifact(
    context: RequestContext,
    conversationId: string,
    artifactId: string,
  ): Promise<import('@hh/contracts').ArtifactPreview>;
  send(
    context: RequestContext,
    input: SendMessageInput & { trigger?: RunTrigger },
  ): Promise<MessageReceipt>;
  eventDeliveryAdmission(
    context: RequestContext,
    conversationId: string,
    deliveryId?: string,
  ): Promise<{ status: 'accepted' | 'deferred' } | { status: 'ready'; runId: string | null }>;
  /** Trusted internal admission: persist in the business queue, never steer an active Run. */
  enqueueBackground(
    context: RequestContext,
    input: SendMessageInput & {
      policy: BackgroundRunPolicy;
      trigger: RunTrigger;
      /** Require this managed target atomically with admission; mismatch rejects without queuing. */
      expectedTarget?: BackgroundRunTarget;
    },
  ): Promise<MessageReceipt>;
  /** Persist an in-flight instruction and its native receipt without creating a queued Turn. */
  respondUserInput(
    context: RequestContext,
    input: {
      conversationId: string;
      runId: string;
      requestId: string;
      answers: import('@hh/contracts').RuntimeUserInputAnswers;
    },
  ): Promise<MessageView>;
  steer(context: RequestContext, input: SendMessageInput & { runId: string }): Promise<MessageView>;
  /** Consistent notification facts: all on a cold read, affected turns on an available cursor. */
  attentionInput(
    context: RequestContext,
    checkpoint?: { cursor: string; turns: readonly AttentionTurnReference[] },
  ): Promise<{ input: AttentionInput; reset: boolean }>;
  history(
    context: RequestContext,
    conversationId: string,
    query: { afterSeq?: number; limit: number },
  ): Promise<Page<MessageView>>;
  /** A message window or a selected local message includes its related turns and recorded runs. */
  snapshot(
    context: RequestContext,
    conversationId?: string,
    options?: { messageLimit?: number; messageId?: string; includeRunDetails?: boolean },
  ): Promise<ConversationSnapshot>;
  /** Session controls need metadata and unfinished turns. Preparing an idle session also needs its messages. */
  runtimeState(
    context: RequestContext,
    conversationId?: string,
    options?: { messageLimitIfIdle?: number },
  ): Promise<Pick<ConversationSnapshot, 'conversations' | 'turns' | 'messages'>>;
  decisionState(
    context: RequestContext,
    mainConversationId: string,
  ): Promise<{
    goalConversations: { goalId: string; conversationId: string }[];
    pendingTurns: Pick<TurnView, 'conversationId' | 'state' | 'updatedAt'>[];
    recentMessages: (Pick<MessageView, 'role' | 'text' | 'createdAt' | 'sourceRef'> & {
      turnState?: TurnView['state'];
    })[];
    lastHumanMessageAt: string | null;
  }>;
  getRecordedRun(
    context: RequestContext,
    conversationId: string,
    runId: string,
  ): Promise<ConversationRun | null>;
  /** A trusted child execution changed the presentation of its originating Run. */
  notifyRunUpdated(context: RequestContext, conversationId: string, runId: string): Promise<void>;
  /** Lightweight persisted watermark; does not load the Agent's history. */
  syncCursor(context: RequestContext): Promise<string>;
  changes(context: RequestContext, cursor: string, limit?: number): Promise<ConversationChanges>;
  getRun(context: RequestContext, runId: string): Promise<TurnView>;
  cancelTurn(context: RequestContext, conversationId: string, turnId: string): Promise<TurnView>;
  reconcileTurn(context: RequestContext, conversationId: string, turnId: string): Promise<TurnView>;
  acceptRunResult(
    context: RequestContext,
    turnId: string,
    result: ConversationRunUpdate,
  ): Promise<void>;
  findExternalMessage(
    context: RequestContext,
    conversationId: string,
    messageKey: string,
  ): Promise<Pick<MessageView, 'messageId' | 'createdAt'> | null>;
  appendExternalMessage(
    context: RequestContext,
    input: ExternalMessageInput,
  ): Promise<MessageView & { speakBudget?: { last2h: number; sinceHuman: number } }>;
  resume(context: RequestContext): Promise<void>;
  /** Pause queue dispatch only if the service is still idle after pending dispatches settle. */
  tryPauseDispatch(isIdle: () => boolean): Promise<boolean>;
  close(): Promise<void>;
}
