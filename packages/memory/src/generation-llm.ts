import { captureHarnessPrompt, captureModelOutput } from '@hi-harness/model-usage';
import type { RequestContext } from '@hi-harness/contracts';
import { createLogger } from '@hi-harness/observability';
import type {
  CompatibleLlmConfiguration,
  GraphLlmConfiguration,
  MemoryModelCompletion,
} from './ports.js';
import { requestModelJson, jsonText } from './llm.js';
import type { MemoryModel, MemoryModelBudget, MemoryRequest } from './generation-api.js';
import {
  estimateMemoryInputTokens,
  memoryGenerationPrompt,
  checkMemoryBudget,
  computeMemoryModelBudget,
  freezeMemoryBudget,
} from './generation-request.js';

export interface MemoryGenerationModelSelection {
  /** Omitted reference follows the Agent Runtime model selected in settings. */
  model?: string;
  configurationId?: string;
  accountProviderId?: string;
}
/** Runtime 模型列表里的模型。 */
export interface MemoryGenerationProfileModel {
  profileId: string;
  model?: string;
  provider?: string;
}
/** 记忆生成模型引用：Runtime 模型列表、模型设置中的配置，或直连 HTTP 接口。 */
export type MemoryGenerationModelRef =
  | { kind: 'profile'; profile?: MemoryGenerationProfileModel }
  | { kind: 'settings'; settings: MemoryGenerationModelSelection }
  | { kind: 'direct'; direct: CompatibleLlmConfiguration };

/** 解析模型返回的 JSON 文本（容忍围栏与前后缀）；由调用方按 schema 严格校验。 */
export function parseMemoryGenerationOutput(text: string): unknown {
  return JSON.parse(jsonText(text));
}

/**
 * 通过 Runtime Profile 模型列表、模型设置或直连 HTTP 接口
 * 完成记忆生成与裁定调用；Codex CLI 额度耗尽时的替代路径。
 * 每次 generate 按请求作用域解析配置。
 */
export function createLlmMemoryModel(options: {
  /** 解析本次请求使用的模型引用；返回 null 表示未配置，由调用方回退。 */
  resolve: (context: RequestContext) => Promise<MemoryGenerationModelRef | null>;
  complete: MemoryModelCompletion;
  /** profile 引用的宿主推理通道；未提供时 profile 引用不可用。 */
  completeProfile?: (
    context: RequestContext,
    input: {
      profile?: MemoryGenerationProfileModel;
      prompt: string;
      maxOutputTokens: number;
      signal: AbortSignal;
    },
  ) => Promise<string>;
  /** Planning passes null so the host can read metadata without resolving credentials.
   * Dispatch passes the selected reference for a final check before inference. */
  resolveBudget?: (
    context: RequestContext,
    ref: MemoryGenerationModelRef | null,
  ) => Promise<MemoryModelBudget | undefined>;
  unknownInputBudget?: number;
  contextWindow?: number;
  timeoutMs?: number;
}): MemoryModel {
  const log = createLogger('memory-model');
  const { contextWindow, unknownInputBudget } = options;
  async function resolveBudget(context: RequestContext, ref: MemoryGenerationModelRef | null) {
    const resolved = await options.resolveBudget?.(context, ref);
    if (!resolved) return computeMemoryModelBudget({ contextWindow, unknownInputBudget });
    if (contextWindow === undefined) return freezeMemoryBudget(resolved);
    return computeMemoryModelBudget({
      contextWindow,
      maxInputTokens: resolved.maxInputTokens,
      maxOutputTokens: resolved.maxOutputTokens,
      desiredOutputTokens: resolved.outputBudget,
      sources: { ...resolved.sources, contextWindow: 'explicit' },
    });
  }
  return {
    model: 'model-settings',
    ...(contextWindow === undefined ? {} : { contextWindow }),
    budgetFor: (context) => resolveBudget(context, null),
    async generate(context, request: MemoryRequest, callOptions) {
      callOptions?.signal?.throwIfAborted();
      const resolved = await options.resolve(context);
      if (!resolved) throw new Error('memory_generation_model_unselected');
      const current = await resolveBudget(context, resolved);
      const budget = callOptions?.budget ?? current;
      checkMemoryBudget(budget, current);
      const requestBytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
      const sourceIds = [
        ...request.events.map((event) => event.sourceId),
        ...request.sessions.map((session) => session.sourceId),
      ];
      if (estimateMemoryInputTokens(request) > budget.inputBudget)
        throw new Error('memory_input_exceeds_budget');
      const prompt = memoryGenerationPrompt(request);
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 600_000);
      const signal = callOptions?.signal ? AbortSignal.any([callOptions.signal, timeout]) : timeout;
      signal.throwIfAborted();
      let output: unknown;
      if (resolved.kind === 'profile') {
        if (!options.completeProfile) throw new Error('memory_profile_completion_unavailable');
        captureHarnessPrompt(prompt);
        const text = await options.completeProfile(context, {
          ...(resolved.profile ? { profile: resolved.profile } : {}),
          prompt,
          maxOutputTokens: budget.outputBudget,
          signal,
        });
        captureModelOutput(text);
        output = parseMemoryGenerationOutput(text);
      } else {
        const config: GraphLlmConfiguration =
          resolved.kind === 'direct'
            ? {
                ...resolved.direct,
                maxOutputTokens: Math.min(resolved.direct.maxOutputTokens, budget.outputBudget),
              }
            : {
                provider: 'model-settings',
                ...resolved.settings,
                timeoutMs: options.timeoutMs ?? 600_000,
                maxOutputTokens: budget.outputBudget,
              };
        log.info('memory_model.started', {
          model: config.provider === 'model-settings' ? 'model-settings' : config.model,
          protocol: config.provider === 'openai-compatible' ? (config.protocol ?? 'openai') : null,
          requestBytes,
          eventCount: request.events.length,
          sessionSourceCount: request.sessions.length,
          sourceIds,
        });
        output = await requestModelJson(
          config,
          options.complete,
          context,
          prompt,
          signal,
          'memory-compress',
        );
      }
      log.info('memory_model.finished', {
        model: resolved.kind === 'direct' ? resolved.direct.model : resolved.kind,
        requestBytes,
        sourceIds,
      });
      return { output };
    },
  };
}
