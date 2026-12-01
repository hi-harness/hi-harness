import type { PiOptions } from '@hh/harness-driver-pi/contract';
export type { PiOptions } from '@hh/harness-driver-pi/contract';
import { randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import type { Usage } from '@earendil-works/pi-ai';
import type {
  AgentSession,
  Extension as PiExtension,
  ModelRuntime,
  SessionManager,
  ToolCallEvent,
  ToolDefinition,
  ToolResultEvent,
} from '@earendil-works/pi-coding-agent';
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
  ShellEnvironment,
  TokenUsage,
} from '@hh/harness-adapter/driver';
import { customCatalog, customModels } from '@hh/harness-adapter/driver';
import { optional, traceText } from '@hh/harness-adapter/driver';
import { PiToolOutput } from './pi-tool-output.js';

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
  agent: AgentSession;
  manager: SessionManager;
  snapshot: Snapshot;
  model: CustomModel;
  allowed: Set<'command' | 'file-change'>;
  output: PiToolOutput;
  run?: {
    id: string;
    cancelled: boolean;
    callTool: Parameters<DriverPort['run']>[2];
    execution?: DriverExecution;
  };
}

/** In-process Pi SDK. The host owns resources, credentials and business tool authorization. */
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
  private modelRuntime?: Promise<ModelRuntime>;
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
    const { SessionManager } = await import('@earendil-works/pi-coding-agent');
    const needle = input.query?.trim().toLocaleLowerCase();
    const all = (await SessionManager.list(this.options.cwd, this.options.sessionDir))
      .map((item) => ({
        nativeSessionId: item.id,
        nativeSessionVersion: item.id,
        title: item.name ?? item.firstMessage,
        updatedAt: item.modified.getTime(),
      }))
      .filter((item) => !needle || item.title.toLocaleLowerCase().includes(needle));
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

  private async history(nativeId: string): Promise<SessionManager> {
    if (!this.options.sessionDir) throw new Error('Pi history requires a session directory');
    const { SessionManager } = await import('@earendil-works/pi-coding-agent');
    const file = SessionManager.findById(this.options.cwd, nativeId, this.options.sessionDir);
    if (!file) throw new Error('Pi native session was not found');
    const manager = SessionManager.open(file, this.options.sessionDir);
    if (manager.getSessionId() !== nativeId) throw new Error('Pi native session identity changed');
    return manager;
  }

  async readHistorySession(nativeId: string) {
    const manager = await this.history(nativeId);
    const messages: Awaited<ReturnType<NonNullable<DriverPort['readHistorySession']>>>['messages'] =
      [];
    let nativeRunId: string | undefined;
    let model: ModelSelection | undefined;
    for (const entry of manager.getBranch()) {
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
          manager.getSessionName() ??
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
    return {
      name: this.name,
      version: '1.5.2',
      availability: this.disposed ? 'unavailable' : 'ready',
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

  private async prepareModels(): Promise<ModelRuntime> {
    this.modelRuntime ??= (async () => {
      const [{ ModelRuntime }, { InMemoryCredentialStore }] = await Promise.all([
        import('@earendil-works/pi-coding-agent'),
        import('@earendil-works/pi-ai'),
      ]);
      const runtime = await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsPath: null,
        allowModelNetwork: false,
        refreshOnCreate: false,
      });
      for (const model of this.custom) {
        runtime.registerProvider(model.provider, {
          baseUrl: model.baseUrl,
          api: model.protocol === 'responses' ? 'openai-responses' : 'openai-completions',
          models: [
            {
              id: model.id,
              name: model.name ?? model.id,
              reasoning: false,
              // 官方 Responses 会按严格模式处理省略 strict 的工具。声明支持该字段后，Pi 会为宿主工具发送 strict: false。
              ...(model.protocol === 'responses' &&
              new URL(model.baseUrl).origin === 'https://api.openai.com'
                ? { compat: { supportsStrictMode: true } }
                : {}),
              input: ['text'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: model.contextWindow ?? 131072,
              maxTokens: model.maxOutputTokens ?? 8192,
            },
          ],
        });
        // Pi requires an auth value even for local endpoints without authentication.
        await runtime.setRuntimeApiKey(model.provider, model.apiKey ?? 'no-key-required');
      }
      return runtime;
    })();
    return this.modelRuntime;
  }

  async create(snapshot: Snapshot): Promise<string> {
    const { SessionManager } = await import('@earendil-works/pi-coding-agent');
    const cwd = snapshot.cwd ?? this.options.cwd;
    return this.open(
      snapshot,
      this.options.sessionDir
        ? SessionManager.create(cwd, this.options.sessionDir)
        : SessionManager.inMemory(cwd),
    );
  }

  private async open(snapshot: Snapshot, manager: SessionManager): Promise<string> {
    if (this.disposed) throw new Error('Driver disposed');
    if (snapshot.permission === 'auto') throw new Error('Pi supports ask or full permission');
    const model = this.select(snapshot.model);
    const pi = await import('@earendil-works/pi-coding-agent');
    const modelRuntime = await this.prepareModels();
    const cwd = snapshot.cwd ?? this.options.cwd;
    if (manager.getCwd() !== resolve(cwd)) throw new Error('Pi session working directory changed');
    let state: PiSession;
    const extension: PiExtension = {
      path: '<host>',
      resolvedPath: '<host>',
      sourceInfo: pi.createSyntheticSourceInfo('<host>', { source: 'host' }),
      handlers: new Map([
        ['before_agent_start', [async () => ({ systemPrompt: state.snapshot.systemPrompt })]],
        [
          'tool_result',
          [
            async (event: unknown) => {
              const result = event as ToolResultEvent;
              const block = result.content[0];
              if (block?.type === 'text' && snapshot.tools.some((t) => t.name === result.toolName))
                return state.output.truncate(result.toolName, block.text, result.isError);
            },
          ],
        ],
        [
          'tool_call',
          [
            async (event: unknown) => {
              const call = event as ToolCallEvent;
              const kind =
                call.toolName === 'bash'
                  ? 'command'
                  : ['write', 'edit'].includes(call.toolName)
                    ? 'file-change'
                    : undefined;
              if (!kind || state.snapshot.permission === 'full' || state.allowed.has(kind)) return;
              const decision = await state.run?.execution?.approve({
                id: call.toolCallId,
                source: 'native',
                scope: 'run',
                continuation: 'same-run',
                kind,
                callId: call.toolCallId,
                details: {
                  cwd,
                  ...(call.toolName === 'bash'
                    ? { command: call.input.command as string }
                    : { changes: [(call.input as { path: string }).path] }),
                },
              });
              if (decision === 'allow-session') state.allowed.add(kind);
              if (decision !== 'allow' && decision !== 'allow-session')
                return { block: true, reason: 'The user did not approve this action.' };
            },
          ],
        ],
      ]),
      tools: new Map(),
      messageRenderers: new Map(),
      commands: new Map(),
      flags: new Map(),
      shortcuts: new Map(),
    };
    const extensions = {
      extensions: [extension],
      errors: [],
      runtime: pi.createExtensionRuntime(),
    };
    const { session: agent } = await pi.createAgentSession({
      cwd,
      modelRuntime,
      model: modelRuntime.getModel(model.provider, model.id)!,
      sessionManager: manager,
      settingsManager: pi.SettingsManager.inMemory(),
      tools: [...nativeTools, ...snapshot.tools.map((tool) => tool.name)],
      customTools: [
        ...(this.options.shellEnvironment || snapshot.env
          ? [this.bashTool(pi, cwd, snapshot.env, this.options.shellEnvironment)]
          : []),
        ...snapshot.tools.map(
          (tool): ToolDefinition => ({
            name: tool.name,
            label: tool.name,
            description: tool.description,
            parameters: tool.inputSchema as ToolDefinition['parameters'],
            async execute(callId, input) {
              const result = await state.run!.callTool(tool.name, input as Json, callId);
              return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
            },
          }),
        ),
      ],
      resourceLoader: {
        getExtensions: () => extensions,
        getSkills: () => ({ skills: [], diagnostics: [] }),
        getPrompts: () => ({ prompts: [], diagnostics: [] }),
        getThemes: () => ({ themes: [], diagnostics: [] }),
        getAgentsFiles: () => ({ agentsFiles: [] }),
        getSystemPrompt: () => snapshot.systemPrompt,
        getSystemPromptSource: () => undefined,
        getAppendSystemPrompt: () => [],
        getAppendSystemPromptSources: () => [],
        extendResources() {},
        async reload() {},
      },
    });
    state = {
      agent,
      manager,
      snapshot,
      model,
      allowed: new Set(),
      output: new PiToolOutput(manager.getSessionFile()),
    };
    const id = manager.getSessionId();
    this.sessions.set(id, state);
    return id;
  }

  private bashTool(
    pi: typeof import('@earendil-works/pi-coding-agent'),
    cwd: string,
    sessionEnv: Snapshot['env'],
    environment?: ShellEnvironment,
  ): ToolDefinition {
    const definition = pi.createBashToolDefinition(cwd);
    return pi.defineTool({
      ...definition,
      async execute(id, input, signal, onUpdate, context) {
        const additions = {
          ...(await environment?.prepare(signal, sessionEnv, cwd)),
          ...sessionEnv,
        };
        signal?.throwIfAborted();
        const tool = pi.createBashToolDefinition(cwd, {
          spawnHook: (spawn) => ({ ...spawn, env: { ...spawn.env, ...additions } }),
        });
        return tool.execute(id, input, signal, onUpdate, context);
      },
    });
  }

  async resume(nativeId: string, snapshot: Snapshot): Promise<void> {
    await this.open(snapshot, await this.history(nativeId));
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
    const { agent, model } = state;
    const runtime = await this.prepareModels();
    if (agent.model?.id !== model.id || agent.model.provider !== model.provider)
      await agent.setModel(runtime.getModel(model.provider, model.id)!);
    const run = {
      id: randomUUID(),
      cancelled: false,
      callTool,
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
    const unsubscribe = agent.subscribe((event) => {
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
    });
    const abort = () => {
      run.cancelled = true;
      void agent.abort();
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (signal?.aborted) run.cancelled = true;
      else {
        state.manager.appendCustomEntry('harness-run', run.id);
        await agent.prompt(input, {
          expandPromptTemplates: false,
          preflightResult(disposition) {
            if (disposition === 'started') execution?.started(run.id);
            // Abort during Pi's async preflight must also reach the newly active run.
            if (disposition === 'started' && run.cancelled) void agent.abort();
          },
        });
      }
      return {
        nativeId: run.id,
        status: run.cancelled ? 'cancelled' : failureReason ? 'failed' : 'completed',
        text,
        ...(!run.cancelled && failureReason ? { failureReason } : {}),
      };
    } finally {
      if (run.cancelled || failureReason) agent.clearQueue();
      signal?.removeEventListener('abort', abort);
      unsubscribe();
      delete state.run;
    }
  }

  async interrupt(nativeId: string, runId: string): Promise<void> {
    const state = this.sessions.get(nativeId)!;
    if (state.run?.id !== runId) throw new Error('Pi run is no longer active');
    state.run.cancelled = true;
    await state.agent.abort();
  }

  async steer(nativeId: string, runId: string, input: string): Promise<ControlReceipt> {
    const state = this.sessions.get(nativeId)!;
    if (state.run?.id !== runId || !state.agent.isStreaming)
      return { status: 'not_supported', disposition: 'next-turn' };
    await state.agent.steer(input);
    if (state.agent.isIdle && state.agent.getSteeringMessages().length) {
      state.agent.clearQueue();
      return { status: 'not_supported', disposition: 'next-turn' };
    }
    return { status: 'accepted' };
  }

  async close(nativeId: string): Promise<void> {
    const state = this.sessions.get(nativeId)!;
    await state.agent.abort();
    state.agent.dispose();
    this.sessions.delete(nativeId);
    await state.output.close();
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
