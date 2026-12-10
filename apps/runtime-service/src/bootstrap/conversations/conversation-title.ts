import { ApplicationError } from '@hh/contracts';
import type {
  ConversationView,
  MessageView,
  RequestContext,
  RuntimeModel,
  RuntimeModelSelection,
} from '@hh/contracts';

import { createLogger } from '@hh/observability';
import type { PromptService } from '@hh/prompts';
import type { ConfiguredRuntimeHost } from '@hh/runtime';

const log = createLogger('conversation-title');
/** 侧栏标题与本地截断标题保持同一长度。 */
const titleCodePoints = 40;
/** 只把开头一段用户输入交给小模型，标题不依赖后面的内容。 */
const materialCodePoints = 2000;
const modelTimeoutMs = 15_000;
/**
 * 标题本身很短，但思考型模型会先用输出预算推理，预算太小只会拿到截断结果
 * （Responses API 返回 incomplete，chat-completions 返回 finish_reason=length）。
 * 512 在推理模型上常被思考整段吃掉、只拿到空白，所以放宽到 1024。
 */
const modelOutputTokens = 1024;

const edgeQuotes = /^["'“”‘’「」『』《》]+|["'“”‘’「」『』《》]+$/;
const endPunctuation = /[。．.]+$/;

/** 标题取模型首行：去掉引号、标签和句末标点，折叠空白后按侧栏长度截断。 */
export function readSidechatTitle(text: string) {
  const line = text
    .split('\n')
    .map((item) => item.trim())
    .find(Boolean);
  let bare = (line ?? '').replace(/^(title|标题)\s*[:：]\s*/i, '');
  // 模型可能把引号和句末标点叠在一起（如「标题」。），逐层剥到不再变化为止。
  for (;;) {
    const next = bare
      .replace(edgeQuotes, '')
      .replace(endPunctuation, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (next === bare) break;
    bare = next;
  }
  return bare ? Array.from(bare).slice(0, titleCodePoints).join('') : undefined;
}

/**
 * 新建 hi harness 旁聊的首条消息标题。按轻量模型、这个旁聊选中的模型、本地兜底推理
 * 的顺序各试一次；全部拿不到可用标题时返回 undefined，保留首条消息的截断标题。
 */
export function createConversationTitle(options: {
  runtimes: ConfiguredRuntimeHost;
  prompts: PromptService;
  reviewModelPriority?: readonly string[];
  models?: ReturnType<typeof import('@hh/runtime').createRuntimeModelSettings>;
  /** 界面语言，仅在用户消息本身看不出语言时使用。 */
  locale?: () => Promise<'en' | 'zh-CN'>;
}) {
  const priority = [...(options.reviewModelPriority ?? []), 'deepseek-flash', 'gpt-6-luna'];
  type TitleTarget =
    | { channel: string; profileId: string; model?: string; provider?: string }
    | { channel: string; model: string; configurationId: string }
    | { channel: string; model: string; accountProviderId: string }
    /** 与 Profile 种类无关的本地兜底推理，分发用它处理后台小模型任务。 */
    | { channel: string; defaultInference: true };

  /**
   * 已保存的模型配置和账号模型：与 Runtime 种类无关，pi 这类没有原生推理目录的
   * Runtime 只能靠它拿后台小模型。和输出审查用同一个目录来源。
   */
  async function configured(context: RequestContext): Promise<RuntimeModel[]> {
    const sources = options.models?.inferenceModelCatalogs(context) ?? [];
    const models: RuntimeModel[] = [];
    for (const result of await Promise.allSettled(sources))
      if (result.status === 'fulfilled')
        models.push(...result.value.filter((model) => model.available !== false));
    return models;
  }

  /** 配置和账号模型走模型设置，其余交给这个旁聊的 Runtime。 */
  function target(model: RuntimeModelSelection, profileId: string): TitleTarget | undefined {
    if (model.configurationId)
      return options.models
        ? { channel: model.id, model: model.id, configurationId: model.configurationId }
        : undefined;
    if (model.accountProviderId)
      return options.models
        ? { channel: model.id, model: model.id, accountProviderId: model.accountProviderId }
        : undefined;
    return {
      channel: model.id,
      profileId,
      model: model.id,
      ...(model.provider ? { provider: model.provider } : {}),
    };
  }

  /**
   * 按优先级给出标题通道：轻量模型 → 这个旁聊选中的模型 → 目录里的模型 → 本地兜底推理。
   * 前一个通道拿不到可用标题时换下一个，避免一次失败就退回截断标题。
   */
  async function targets(
    context: RequestContext,
    conversation: ConversationView,
  ): Promise<TitleTarget[]> {
    const profileId = conversation.runtimeProfileId;
    // 还没选 Runtime 的旁聊不做任何模型调用。
    if (!profileId) return [];
    let native: readonly RuntimeModel[] = [];
    try {
      native = await options.runtimes.nativeInferenceModels(context, profileId);
    } catch {
      // 目录不可用不阻止用这个旁聊已选的模型生成标题。
    }
    const saved = await configured(context);
    const available = native.filter((model) => model.available !== false);
    // 轻量模型先看已保存的配置或账号模型：pi 的原生目录里没有后台小模型。
    const cheap = priority
      .map(
        (id) =>
          saved.find((model) => model.id.split('/').at(-1) === id) ??
          available.find(
            (model) =>
              !model.configurationId &&
              !model.accountProviderId &&
              model.id.split('/').at(-1) === id,
          ),
      )
      .find(Boolean);
    const candidates: TitleTarget[] = [];
    const push = (choice: TitleTarget | undefined) => {
      // 同一个模型只试一次：不同通道解决的是能不能调通，不是换个名字重试。
      if (choice && !candidates.some((item) => item.channel === choice.channel))
        candidates.push(choice);
    };
    if (cheap) push(target(cheap, profileId));
    const selected = conversation.runtimeModel;
    if (selected) push(target(selected, profileId));
    // 都没有时用目录里的第一个模型：原生推理缺模型会直接失败。
    const fallback = saved[0] ?? available[0];
    if (fallback) push(target(fallback, profileId));
    else push({ channel: profileId, profileId });
    // 最后一环不依赖 Profile 种类：由分发决定本地兜底推理，pi/opencode 也能拿到标题。
    push({ channel: 'default-inference', defaultInference: true });
    return candidates;
  }


  async function complete(context: RequestContext, prompt: string, choice: TitleTarget) {
    const common = {
      prompt,
      maxOutputTokens: modelOutputTokens,
      signal: AbortSignal.timeout(modelTimeoutMs),
      namespace: 'conversation-title',
    };
    if ('defaultInference' in choice)
      // 不指定 Profile：交给分发的本地兜底推理，pi/opencode 这类 Runtime 也能拿到标题。
      return options.runtimes.complete(context, undefined, common);
    if ('profileId' in choice)
      return options.runtimes.complete(context, choice.profileId, {
        ...common,
        ...(choice.model ? { model: choice.model } : {}),
        ...(choice.provider ? { provider: choice.provider } : {}),
      });
    return options.models!.complete(context, {
      ...common,
      model: choice.model,
      ...('configurationId' in choice
        ? { configurationId: choice.configurationId }
        : { accountProviderId: choice.accountProviderId }),
    });
  }

  return async function generateTitle(
    context: RequestContext,
    input: { conversation: ConversationView; message: MessageView },
  ): Promise<string | undefined> {
    const candidates = await targets(context, input.conversation);
    if (!candidates.length) {
      // 回退到截断标题是既定行为；记录卡在哪一环，否则标题不生成时没有任何信号。
      log.info('sidechat_title.target_missing', {
        profileId: input.conversation.runtimeProfileId ?? null,
        hasRuntimeModel: Boolean(input.conversation.runtimeModel),
        hasModelSettings: Boolean(options.models),
      });
      return undefined;
    }
    let prompt: string;
    try {
      prompt = (
        await options.prompts.render({
          id: 'conversation.title',
          version: '1.0.0',
          variables: {
            language: (await options.locale?.()) === 'zh-CN' ? '简体中文' : 'English',
            materials: JSON.stringify({
              message: Array.from(input.message.text).slice(0, materialCodePoints).join(''),
            }),
          },
        })
      ).text;
    } catch (error) {
      log.warn('sidechat_title.prompt_failed', {
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
      return undefined;
    }
    const failures: { channel: string; code: string; reason?: string; errorType?: string }[] = [];
    // 逐个通道尝试：拿不到可用标题就换下一个，而不是一次失败就退回截断标题。
    for (const choice of candidates) {
      const { channel } = choice;
      try {
        const title = readSidechatTitle(await complete(context, prompt, choice));
        if (title) return title;
        // 空白输出只记录通道，不把模型输出或用户内容写进日志。
        failures.push({ channel, code: 'blank_output' });
      } catch (error) {
        failures.push({
          channel,
          errorType: error instanceof Error ? error.name : 'Unknown',
          // 失败原因是固定标识（model_http_error / model_output_truncated 等），不含密钥或模型输出。
          code: error instanceof ApplicationError ? error.code : 'generation_failed',
          ...(error instanceof ApplicationError ? { reason: error.message } : {}),
        });
      }
    }
    log.warn('sidechat_title.generation_failed', { attempts: failures });
    return undefined;
  };
}
