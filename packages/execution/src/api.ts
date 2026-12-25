import type {
  RequestContext,
  Run,
  RunOwner,
  ContextPack,
  RuntimeEvent,
  RuntimeControlReceipt,
  RuntimeSteerOptions,
} from '@hi-harness/contracts';

export interface SubmitRunInput {
  /** Assigned by the host from the trigger. Omitted callers use the background lane. */
  priority?: 'interactive' | 'background';
  owner: RunOwner;
  idempotencyKey: string;
  context: ContextPack;
  runtimeProfileId: string;
  runtimeSessionId: string;
}
/** One Run lifecycle; currently only conversation owners are supported. */
export interface ExecutionService {
  submit(context: RequestContext, input: SubmitRunInput): Promise<Run>;
  get(context: RequestContext, runId: string): Promise<Run | null>;
  cancel(context: RequestContext, runId: string): Promise<Run>;
  steer(
    context: RequestContext,
    runId: string,
    instruction: string,
    options?: RuntimeSteerOptions,
  ): Promise<RuntimeControlReceipt>;
  canSteerCurrent(context: RequestContext, runId: string): Promise<boolean>;
  /** profileId is supplied from the stored Conversation Session for legacy Run records. */
  reconcile(
    context: RequestContext,
    runId: string,
    profileId?: string,
    onPending?: (completion: Promise<Run>) => void,
  ): Promise<Run>;
  respondUserInput(
    context: RequestContext,
    runId: string,
    requestId: string,
    answers: import('@hi-harness/contracts').RuntimeUserInputAnswers,
  ): Promise<void>;
  respondApproval(
    context: RequestContext,
    runId: string,
    approvalId: string,
    decision: 'allow' | 'deny' | 'allow-always',
  ): Promise<void>;
  /** True only for confirmed success with a reply still to recover. */
  hasPendingReply?(context: RequestContext, runId: string): Promise<boolean>;
  isIdle(): boolean;
  close(): Promise<void>;
}
export interface ExecutionServiceOptions {
  /** Absolute budget from execution admission through the terminal receipt, including approvals. */
  runTimeoutMs?: number;
  /** Defaults to four across the service. Above one, reserve one place for interactive runs. */
  maxConcurrentRuns?: number;
  storage: import('@hi-harness/storage').StorageService;
  runtimes: import('@hi-harness/runtime').ConfiguredRuntimeHost;
  /** Keep progress provisional while awaitingReply. Return stale for an older text snapshot. */
  onEvent(
    context: RequestContext,
    owner: RunOwner,
    runId: string,
    event: RuntimeEvent,
    awaitingReply?: boolean,
  ): Promise<void | 'stale'>;
  onReplyError?(context: RequestContext, run: Run, error: unknown): void;
}
