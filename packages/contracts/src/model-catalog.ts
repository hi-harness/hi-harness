import { ApplicationError } from './errors.js';
import type { ModelCatalogEntry, ModelMetadata, RuntimeModelProtocol } from './model.js';

function catalogText(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.trim();
  if (text && text.length <= 256 && !/[\u0000-\u001f\u007f]/.test(text)) return text;
}

function metadata(protocol: RuntimeModelProtocol, item: Record<string, unknown>): ModelMetadata {
  const result: ModelMetadata = {};
  function capacity(
    field: 'contextWindow' | 'maxInputTokens' | 'maxOutputTokens',
    ...values: unknown[]
  ) {
    for (const value of values) {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
        result[field] = value;
        return;
      }
    }
  }
  if (protocol === 'gemini') {
    capacity('maxInputTokens', item.inputTokenLimit);
    capacity('maxOutputTokens', item.outputTokenLimit);
  } else if (protocol === 'anthropic-messages') {
    capacity('maxInputTokens', item.max_input_tokens);
    capacity('maxOutputTokens', item.max_tokens);
  } else {
    const top = item.top_provider as Record<string, unknown> | undefined;
    capacity(
      'contextWindow',
      item.context_window,
      item.context_length,
      item.max_model_len,
      top?.context_length,
    );
    capacity(
      'maxOutputTokens',
      item.max_output_tokens,
      item.max_completion_tokens,
      top?.max_completion_tokens,
    );
    const levels = item.supported_reasoning_levels;
    if (Array.isArray(levels) && levels.length <= 32) {
      const efforts = levels
        .map((level) => catalogText(level?.effort ?? level))
        .filter((v): v is string => !!v && /^[a-z][a-z0-9_-]{0,31}$/.test(v));
      if (!levels.length || efforts.length) result.reasoningEfforts = [...new Set(efforts)];
      const effort = catalogText(item.default_reasoning_level);
      if (effort && efforts.includes(effort)) result.defaultReasoningEffort = effort;
    }
    const modalities = (item.architecture as Record<string, unknown> | undefined)?.input_modalities;
    const parameters = item.supported_parameters;
    if (Array.isArray(modalities) && modalities.every((v) => typeof v === 'string'))
      result.capabilities = { imageInput: modalities.includes('image') };
    if (Array.isArray(parameters) && parameters.every((v) => typeof v === 'string'))
      result.capabilities = {
        ...result.capabilities,
        toolCalling: parameters.includes('tools'),
        structuredOutput:
          parameters.includes('structured_outputs') || parameters.includes('response_format'),
        reasoning: parameters.includes('reasoning') || parameters.includes('reasoning_effort'),
      };
  }
  return result;
}

export function parseModelCatalog(payload: unknown): ModelCatalogEntry[] {
  return parseProtocolModelCatalog('responses', payload);
}

export function parseProtocolModelCatalog(
  protocol: RuntimeModelProtocol,
  payload: unknown,
): ModelCatalogEntry[] {
  const invalid = () => new ApplicationError('unavailable', 'Invalid model catalog');
  if (!payload || typeof payload !== 'object') throw invalid();
  const gemini = protocol === 'gemini';
  const standard = !gemini && 'data' in payload;
  const entries = standard ? payload.data : 'models' in payload ? payload.models : undefined;
  if (!Array.isArray(entries) || (protocol === 'anthropic-messages' && !standard)) throw invalid();
  const models = new Map<string, ModelCatalogEntry>();
  for (const entry of entries) {
    if (standard && typeof entry?.id !== 'string') throw invalid();
    const id = catalogText(
      standard
        ? entry.id
        : gemini
          ? catalogText(entry?.name)?.replace(/^models\//, '')
          : entry?.slug,
    );
    if (!id) continue;
    const model = models.get(id) ?? { id, name: id };
    if (model.name === id)
      model.name = catalogText(gemini ? entry.displayName : entry.display_name) ?? id;
    const fields = metadata(protocol, entry);
    if (Object.keys(fields).length) model.metadata = { ...fields, ...model.metadata };
    models.set(id, model);
  }
  if (entries.length && !models.size) throw invalid();
  return [...models.keys()].sort().map((id) => models.get(id)!);
}
