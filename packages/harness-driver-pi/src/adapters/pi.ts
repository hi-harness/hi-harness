import type { PiOptions } from '@hh/harness-driver-pi/contract';
export type { PiOptions } from '@hh/harness-driver-pi/contract';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Usage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type {
  ControlReceipt,
  CustomModel,
  DriverExecution,
  Extension,
  DriverPort,
  DriverCapabilities,
  CapabilityDescriptor,
  HarnessInfo,
  Json,
  ModelSelection,
  RunFailureReason,
  RunResult,
  Snapshot,
  TokenUsage,
} from '@hh/harness-adapter/driver';
import { customCatalog, customModels } from '@hh/harness-adapter/driver';
import { optional, traceText } from '@hh/harness-adapter/driver';
import { PiRpc, type HostCall } from './pi-rpc.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const nativeTools = ['read', 'bash', 'edit', 'write'];
function modelFailure(message = ''): RunFailureReason {
  // 两种协议的 SDK 分别使用「400 …」和「供应商 API error (400): …」。
  const status = Number(/^(?:[^\n]*? API error \()?(\d{3})\b/.exec(message)?.[1]);
  if (status === 400) {
    if (
      /function tools with reasoning_effort are not supported/i.test(message) &&
      message.includes('/v1/responses')
    )
      return 'model_tools_require_responses';
    if (/regex lookaround is not supported/i.test(message)) return 'model_tool_regex_unsupported';
    if (
      /invalid[_ ](?:json[_ ]schema|function[_ ]parameters)|invalid schema for function/i.test(
        message,
      )
    )
      return 'model_tool_schema_invalid';
    return 'model_request_rejected';
  }
  if (status === 401 || status === 403) return 'model_authorization_failed';
  if (status === 429) return 'model_rate_limited';
  if (status >= 500 && status < 600) return 'model_service_unavailable';
  return 'runtime_failed';
}

interface PiSession {
  rpc: PiRpc;
  snapshot: Snapshot;
  model: CustomModel;
  allowed: Set<'command' | 'file-change'>;

  run?: {
    id: string;
    cancelled: boolean;
    signal?: AbortSignal;
    callTool: Parameters<DriverPort['run']>[2];
    execution?: DriverExecution;
  };
}

/** External Pi CLI over RPC. The host owns resources, credentials and business tool authorization. */
export class PiDriver implements DriverPort {
  static readonly customModelProtocols = ['responses', 'chat-completions'] as const;
  readonly name = 'pi';
  readonly capabilities = {
    tools: true,
    systemPrompt: true,
    resume: false,
    sessionCwd: true,
    sessionEnvironment: true,
    events: true,
    models: true,
    modelSelection: true,
    permission: true,
  };
  private readonly custom: CustomModel[];
  private readonly sessions = new Map<string, PiSession>();

  private disposed = false;

  constructor(private readonly options: PiOptions) {
    if (!isAbsolute(options.cwd)) throw new Error('Pi cwd must be absolute');
    if (options.sessionDir !== undefined && !isAbsolute(options.sessionDir))
      throw new Error('Pi session directory must be absolute');
    this.capabilities.resume = options.sessionDir !== undefined;
    this.custom = customModels(options.customModels);
  }

  async listHistorySessions(
    input: {
      query?: string;
      limit?: number;
      cursor?: string;
    } = {},
  ) {
    if (!this.options.sessionDir) throw new Error('Pi history requires a session directory');
    const needle = input.query?.trim().toLocaleLowerCase();
    const rows = await this.queryHistory<
      {
        nativeSessionId: string;
        nativeSessionVersion: string;
        title: string;
        updatedAt: number;
      }[]
    >();
    const all = rows.filter((item) => !needle || item.title.toLocaleLowerCase().includes(needle));
    const offset = input.cursor ? Number(input.cursor) : 0;
    if (!Number.isInteger(offset) || offset < 0) throw new Error('invalid_history_cursor');
    const pageLimit = input.limit ?? all.length;
    const items = all.slice(offset, offset + pageLimit);
    return {
      items,
      ...(input.limit !== undefined && offset + items.length < all.length
        ? { nextCursor: String(offset + items.length) }
        : {}),
    };
  }

  private async queryHistory<T>(id?: string): Promise<T> {
    const directory = this.options.sessionDir;
    if (!directory) throw new Error('Pi history requires a session directory');
    let result: T | undefined;
    const { rpc } = await PiRpc.start(
      this.options,
      this.options.cwd,
      ['--no-session'],
      async (method, data) => {
        if (method === 'bootstrap')
          return {
            models: [],
            tools: [],
            shell: false,
            history: { cwd: this.options.cwd, directory, id },
          };
        if (method === 'history') result = data as T;
        else if (method !== 'ready') throw new Error('Unexpected Pi history call');
      },
    );
    await rpc.stop();
    if (result === null) throw new Error('Pi native session was not found');
    if (result === undefined) throw new Error('Pi history unavailable');
    return result;
  }

  async readHistorySession(nativeId: string) {
    const manager = await this.queryHistory<{ entries: SessionEntry[]; name?: string }>(nativeId);
    const messages: Awaited<ReturnType<NonNullable<DriverPort['readHistorySession']>>>['messages'] =
      [];
    let nativeRunId: string | undefined;
    let model: ModelSelection | undefined;
    for (const entry of manager.entries) {
      if (entry.type === 'model_change') model = { id: entry.modelId, provider: entry.provider };
      if (entry.type === 'custom' && entry.customType === 'harness-run') {
        if (typeof entry.data !== 'string') throw new Error('Invalid Pi run identity');
        nativeRunId = entry.data;
      }
      if (entry.type !== 'message') continue;
      const message = entry.message;
      if (message.role === 'assistant') model = { id: message.model, provider: message.provider };
      if (message.role !== 'user' && message.role !== 'assistant') continue;
      const text =
        typeof message.content === 'string'
          ? message.content
          : message.content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('');
      if (text)
        messages.push({
          id: entry.id,
          role: message.role,
          text,
          createdAt: entry.timestamp,
          ...(nativeRunId ? { nativeRunId } : {}),
        });
    }
    return {
      ...(model ? { model } : {}),
      session: {
        nativeSessionId: nativeId,
        nativeSessionVersion: nativeId,
        title:
          manager.name ??
          messages.find((message) => message.role === 'user')?.text ??
          'New session',
      },
      messages,
    };
  }

  sessionVersion(nativeId: string): string | undefined {
    return this.options.sessionDir ? nativeId : undefined;
  }

  expectSessionVersion(nativeId: string, version: string): void {
    if (version !== nativeId) throw new Error('Pi native session identity changed');
  }

  async listModels() {
    return customCatalog(this.custom);
  }

  async describeCapabilities(): Promise<DriverCapabilities> {
    const info = await this.describe();
    const ready: CapabilityDescriptor =
      info.availability === 'ready'
        ? { status: 'supported' }
        : { status: 'unavailable', reason: 'pi connection is unavailable' };
    return {
      protocolVersion: 1,
      capabilities: {
        'workspace.manage': {
          status: 'unsupported',
          reason: 'Driver does not implement native workspace management',
        },
        'history.search': this.options.sessionDir
          ? ready
          : { status: 'unsupported', reason: 'Native history requires sessionDir' },
        'history.read': this.options.sessionDir
          ? ready
          : { status: 'unsupported', reason: 'Native history requires sessionDir' },
        'session.create': ready,
        'session.resume': this.options.sessionDir
          ? ready
          : { status: 'unsupported', reason: 'Native history requires sessionDir' },
        'session.fork': {
          status: 'unsupported',
          reason: 'Pi Driver does not implement native session fork',
        },
        'session.instructions': ready,
        'session.updateInstructions': ready,
        'session.updateModel': ready,
        'turn.start': ready,
        'turn.reconcile': { status: 'unsupported', reason: 'Pi has no durable run reconciliation' },
        'turn.reconcilePersisted': {
          status: 'unsupported',
          reason: 'Pi has no durable run reconciliation',
        },
      },
      configuration: [
        {
          name: 'cwd',
          scope: 'session',
          schema: { type: 'string', description: 'Absolute working directory' },
        },
        {
          name: 'model',
          scope: 'session',
          schema: {
            type: 'object',
            properties: { id: { type: 'string' }, provider: { type: 'string' } },
            required: ['id'],
            additionalProperties: false,
          },
        },
        { name: 'systemPrompt', scope: 'session', schema: { type: 'string' } },
        { name: 'permission', scope: 'session', schema: { enum: ['ask', 'full'] } },
        {
          name: 'env',
          scope: 'session',
          schema: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Frozen non-secret command environment',
          },
        },
        {
          name: 'sessionDir',
          scope: 'connection',
          schema: {
            type: 'string',
            description: 'Absolute persistent session directory; omission uses in-memory sessions',
          },
        },
      ],
    };
  }
  async describe(): Promise<HarnessInfo> {
    const version = this.disposed
      ? undefined
      : await promisify(execFile)(
          this.options.command ?? 'pi',
          [...(this.options.commandArgs ?? []), '--version'],
          { timeout: 10000 },
        )
          .then((result) => result.stdout.trim())
          .catch(() => undefined);
    return {
      name: this.name,
      version: version ?? 'unknown',
      availability: version ? 'ready' : 'unavailable',
      capabilities: {
        ...this.capabilities,
        interrupt: true,
        steer: true,
        currentRunSteer: true,
        nativeApprovals: 'run',
      },
    };
  }

  validateExtension(extension: Extension): void {
    if (extension.tools?.some((tool) => nativeTools.includes(tool.name)))
      throw new Error('Extension tool conflicts with a Pi native tool');
  }

  private select(selection?: ModelSelection): CustomModel {
    const model = this.custom.find(
      (m) => m.id === selection?.id && m.provider === selection.provider,
    );
    if (!model) throw new Error('Select a configured Pi model before starting a session');
    return model;
  }

  async create(snapshot: Snapshot): Promise<string> {
    return this.open(snapshot);
  }

  private async open(snapshot: Snapshot, nativeId?: string): Promise<string> {
    if (this.disposed) throw new Error('Driver disposed');
    if (snapshot.permission === 'auto') throw new Error('Pi supports ask or full permission');
    const model = this.select(snapshot.model);
    const cwd = snapshot.cwd ?? this.options.cwd;
    const args = this.options.sessionDir
      ? ['--session-dir', this.options.sessionDir]
      : ['--no-session'];
    if (nativeId) {
      const history = await this.queryHistory<{ cwd: string; file: string }>(nativeId);
      if ((await realpath(history.cwd)) !== (await realpath(cwd)))
        throw new Error('Pi session working directory changed');
      args.push('--session', history.file);
    }
    args.push('--tools', [...nativeTools, ...snapshot.tools.map((tool) => tool.name)].join(','));
    const allowed = new Set<'command' | 'file-change'>();
    let state: PiSession;
    const host: HostCall = async (method, data) => {
      if (method === 'bootstrap')
        return {
          models: this.custom,
          tools: snapshot.tools,
          shell: Boolean(this.options.shellEnvironment || snapshot.env),
        };
      if (method === 'ready') return;
      const run = state?.run;
      if (!run) throw new Error('Pi run is no longer active');
      if (method === 'turn') {
        run.execution?.admitted(run.id);
        // Let a caller waiting for admission cancel while the CLI is still in preflight.
        await Promise.resolve();
        return { systemPrompt: state.snapshot.systemPrompt, id: run.id, cancelled: run.cancelled };
      }
      if (run.cancelled) throw new Error('Pi run is no longer active');
      const call = data as { id: string; name: string; input: Record<string, string> };
      if (method === 'tool' && snapshot.tools.some((tool) => tool.name === call.name))
        return run.callTool(call.name, call.input as Json, call.id);
      if (method === 'environment')
        return {
          ...(await this.options.shellEnvironment?.prepare(run.signal, snapshot.env, cwd)),
          ...snapshot.env,
        };
      if (method === 'approve') {
        const kind = call.name === 'bash' ? 'command' : 'file-change';
        if (snapshot.permission === 'full' || allowed.has(kind)) return true;
        const decision = await run.execution?.approve({
          id: call.id,
          callId: call.id,
          source: 'native',
          scope: 'run',
          continuation: 'same-run',
          kind,
          details: {
            cwd,
            ...(kind === 'command'
              ? { command: call.input.command! }
              : { changes: [call.input.path!] }),
          },
        });
        if (decision === 'allow-session') allowed.add(kind);
        return decision === 'allow-session' || decision === 'allow';
      }
      throw new Error('Unknown Pi extension request');
    };
    const { rpc, state: info } = await PiRpc.start(this.options, cwd, args, host);
    if (nativeId && info.sessionId !== nativeId) {
      await rpc.stop();
      throw new Error('Pi native session identity changed');
    }
    state = { rpc, model, snapshot, allowed };
    this.sessions.set(info.sessionId, state);
    return info.sessionId;
  }

  async resume(nativeId: string, snapshot: Snapshot): Promise<void> {
    await this.open(snapshot, nativeId);
  }

  async setSystemPrompt(nativeId: string, systemPrompt: string): Promise<void> {
    this.sessions.get(nativeId)!.snapshot.systemPrompt = systemPrompt;
  }

  setModel(nativeId: string, selection?: ModelSelection): void {
    this.sessions.get(nativeId)!.model = this.select(selection);
  }

  async run(
    nativeId: string,
    input: string,
    callTool: Parameters<DriverPort['run']>[2],
    signal?: AbortSignal,
    execution?: DriverExecution,
  ): Promise<RunResult> {
    const state = this.sessions.get(nativeId)!;
    const { rpc, model } = state;
    await rpc.request({ type: 'set_model', modelId: model.id, provider: model.provider });
    const run = {
      id: randomUUID(),
      cancelled: false,
      callTool,
      ...(signal ? { signal } : {}),
      ...(execution ? { execution } : {}),
    };
    state.run = run;
    let text = '';
    let item = 0;
    let failureReason: RunFailureReason | undefined;
    const usage: TokenUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    };
    const addUsage = (value: Usage) => {
      usage.inputTokens += value.input + value.cacheRead + value.cacheWrite;
      usage.cachedInputTokens += value.cacheRead;
      usage.outputTokens += value.output;
      usage.reasoningOutputTokens += value.reasoning ?? 0;
      usage.totalTokens += value.totalTokens;
      execution?.emit({ type: 'usage.updated', usage: { ...usage } });
    };
    let settled!: () => void;
    let failed!: (error: Error) => void;
    const completion = new Promise<void>((resolve, reject) => {
      settled = resolve;
      failed = reject;
    });
    void completion.catch(() => {});
    rpc.onFailure = failed;
    rpc.onEvent = (event) => {
      if (event.type === 'agent_settled') settled();
      if (event.type === 'message_start' && event.message.role === 'assistant') item++;
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta')
        execution?.emit({
          type: 'text.delta',
          itemId: run.id + ':' + item,
          text: event.assistantMessageEvent.delta,
        });
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        const message = event.message;
        text = message.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('');
        failureReason =
          message.stopReason === 'error' ? modelFailure(message.errorMessage) : undefined;
        run.cancelled ||= message.stopReason === 'aborted';
        addUsage(message.usage);
      }
      if (event.type === 'tool_execution_start' && nativeTools.includes(event.toolName))
        execution?.emit({
          type: 'tool.started',
          callId: event.toolCallId,
          name: event.toolName,
          source: 'native',
          ...optional('input', traceText(event.args)),
        });
      if (event.type === 'tool_execution_end' && nativeTools.includes(event.toolName))
        execution?.emit({
          type: 'tool.completed',
          callId: event.toolCallId,
          name: event.toolName,
          source: 'native',
          failed: event.isError,
          ...optional('output', traceText(event.result)),
        });
      if (event.type === 'compaction_end' && event.result) {
        if (event.result.usage) addUsage(event.result.usage);
        execution?.emit({ type: 'context.compacted' });
      }
      if (event.type === 'auto_retry_start' || event.type === 'auto_retry_end')
        execution?.emit({ type: 'run.retrying', active: event.type === 'auto_retry_start' });
    };
    const abort = () => {
      run.cancelled = true;
      void rpc.request({ type: 'abort' }).catch(failed);
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (signal?.aborted) run.cancelled = true;
      else {
        const reply = await rpc.request({ type: 'prompt', message: input });
        if (reply.disposition === 'started') {
          execution?.started(run.id);
          if (run.cancelled) abort();
          await completion;
        }
      }
      return {
        nativeId: run.id,
        status: run.cancelled ? 'cancelled' : failureReason ? 'failed' : 'completed',
        text,
        ...(!run.cancelled && failureReason ? { failureReason } : {}),
      };
    } finally {
      if (run.cancelled || failureReason)
        await rpc.request({ type: 'clear_queue' }).catch(() => {});
      signal?.removeEventListener('abort', abort);
      delete rpc.onEvent;
      delete rpc.onFailure;
      delete state.run;
    }
  }

  async interrupt(nativeId: string, runId: string): Promise<void> {
    const state = this.sessions.get(nativeId)!;
    if (state.run?.id !== runId) throw new Error('Pi run is no longer active');
    state.run.cancelled = true;
    await state.rpc.request({ type: 'abort' });
  }

  async steer(nativeId: string, runId: string, input: string): Promise<ControlReceipt> {
    const state = this.sessions.get(nativeId)!;
    if (state.run?.id !== runId || !(await state.rpc.request({ type: 'get_state' })).isStreaming)
      return { status: 'not_supported', disposition: 'next-turn' };
    await state.rpc.request({ type: 'steer', message: input });
    return { status: 'accepted' };
  }

  async close(nativeId: string): Promise<void> {
    const state = this.sessions.get(nativeId)!;
    await state.rpc.stop();
    this.sessions.delete(nativeId);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      for (const id of this.sessions.keys()) await this.close(id);
    } finally {
      await this.options.shellEnvironment?.dispose();
    }
  }
}
