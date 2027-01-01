import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { Readable } from 'node:stream';
import { z } from 'zod';
import {
  ApplicationError,
  parseProtocolModelCatalog,
  type ModelProviderEndpoint,
  type ModelCatalogEntry,
  type RuntimeModelProtocol,
} from '@hi-harness/contracts';

export function normalizeEndpoint(endpoint: ModelProviderEndpoint): ModelProviderEndpoint {
  let baseUrl = new URL(endpoint.baseUrl).href.replace(/\/+$/, '');
  if (endpoint.protocol === 'anthropic-messages') baseUrl = baseUrl.replace(/\/v1$/, '');
  if (endpoint.protocol === 'gemini') baseUrl = baseUrl.replace(/\/v1(?:beta)?$/, '');
  const authHeader =
    endpoint.authHeader ??
    (endpoint.protocol === 'gemini'
      ? 'x-goog-api-key'
      : endpoint.protocol === 'anthropic-messages'
        ? 'x-api-key'
        : 'authorization');
  return { protocol: endpoint.protocol, baseUrl, authHeader };
}
export function modelHeaders(endpoint: ModelProviderEndpoint, key?: string | null) {
  const header = normalizeEndpoint(endpoint).authHeader!;
  return {
    'content-type': 'application/json',
    ...(key ? { [header]: header === 'authorization' ? 'Bearer ' + key : key } : {}),
    ...(endpoint.protocol === 'anthropic-messages' ? { 'anthropic-version': '2023-06-01' } : {}),
  };
}
const denied = new BlockList();
for (const subnet of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
]) {
  const [address, bits] = subnet.split('/');
  denied.addSubnet(address!, Number(bits));
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
denied.addSubnet('2001::', 23, 'ipv6');
denied.addSubnet('2001:db8::', 32, 'ipv6');
denied.addSubnet('2002::', 16, 'ipv6');
const forbidden = () => new ApplicationError('forbidden', 'Model endpoint is not permitted');
export async function checkEndpoint(url: URL, shared: boolean) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (
    url.protocol !== 'https:' &&
    (shared || url.protocol !== 'http:' || !['localhost', '127.0.0.1', '::1'].includes(hostname))
  )
    throw forbidden();
  if (!shared) return;
  const addresses = await lookup(hostname, { all: true });
  if (
    !addresses.length ||
    addresses.some(({ address }) =>
      isIPv4(address)
        ? denied.check(address)
        : !globalV6.check(address, 'ipv6') || denied.check(address, 'ipv6'),
    )
  )
    throw forbidden();
  return addresses[0]!;
}

type Init = {
  signal: AbortSignal;
  headers: Record<string, string>;
  method?: string;
  body?: string;
};
export async function modelFetch(url: URL, init: Init, shared: boolean): Promise<Response> {
  init.signal.throwIfAborted();
  const pinned = await new Promise<Awaited<ReturnType<typeof checkEndpoint>>>((resolve, reject) => {
    const abort = () => reject(init.signal.reason);
    init.signal.addEventListener('abort', abort, { once: true });
    checkEndpoint(url, shared)
      .then(resolve, reject)
      .finally(() => init.signal.removeEventListener('abort', abort));
  });
  if (!pinned) return fetch(url.href, { ...init, redirect: 'error' });
  // Keep TLS verification and Host tied to the original name. Never re-resolve at connect time.
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        ...init,
        agent: false,
        family: pinned.family,
        lookup: (_name, _options, done) => done(null, pinned.address, pinned.family),
      },
      (res) => {
        const status = res.statusCode ?? 500;
        if (status >= 300 && status < 400) {
          res.destroy();
          reject(forbidden());
          return;
        }
        resolve(
          new Response([204, 205].includes(status) ? null : (Readable.toWeb(res) as never), {
            status,
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(init.body);
  });
}

export async function boundedJson(
  response: Response,
  budget = { remaining: 2 * 1024 * 1024 },
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new ApplicationError('unavailable', 'Invalid model response');
  const chunks: Uint8Array[] = [];
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    budget.remaining -= part.value.byteLength;
    if (budget.remaining < 0) {
      await reader.cancel();
      throw new ApplicationError('too_large', 'Model response exceeds size limit');
    }
    chunks.push(part.value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new ApplicationError('unavailable', 'Invalid model catalog');
  }
}

export async function discoverModels(
  endpoint: ModelProviderEndpoint,
  key: string | undefined,
  shared: boolean,
) {
  const { baseUrl, protocol } = normalizeEndpoint(endpoint);
  const url = new URL(
    baseUrl +
      (protocol === 'gemini'
        ? '/v1beta/models?pageSize=200'
        : protocol === 'anthropic-messages'
          ? '/v1/models?limit=1000'
          : '/models'),
  );
  const signal = AbortSignal.timeout(10000);
  const budget = { remaining: 2 * 1024 * 1024 };
  const seen = new Set<string>();
  const models = new Map<string, ModelCatalogEntry>();
  for (let page = 0; page < 10; page++) {
    const response = await modelFetch(
      url,
      { headers: modelHeaders(endpoint, key), signal },
      shared,
    );
    if (!response.ok) {
      await response.body?.cancel();
      if ([401, 403].includes(response.status))
        throw new ApplicationError('provider_auth_failed', 'Model catalog authentication failed');
      if (response.status === 429)
        throw new ApplicationError('rate_limited', 'Model catalog rate limited');
      throw new ApplicationError('unavailable', 'Model catalog request failed');
    }
    const payload = (await boundedJson(response, budget)) as Record<string, unknown>;
    const payloadError = upstreamBusinessError(payload);
    if (payloadError) {
      if (payloadError.httpStatus === 401 || payloadError.httpStatus === 403)
        throw new ApplicationError('provider_auth_failed', 'Model catalog authentication failed');
      if (payloadError.httpStatus === 429)
        throw new ApplicationError('rate_limited', 'Model catalog rate limited');
      throw new ApplicationError('unavailable', 'Model catalog request failed');
    }
    for (const model of parseProtocolModelCatalog(protocol, payload)) {
      if (!models.has(model.id)) models.set(model.id, model);
      if (models.size > 2000) throw new ApplicationError('too_large', 'Too many models');
    }
    const gemini = protocol === 'gemini';
    if (
      gemini
        ? payload.nextPageToken === undefined || payload.nextPageToken === ''
        : payload.has_more === undefined || payload.has_more === false
    )
      return [...models.values()];
    const cursor = gemini ? payload.nextPageToken : payload.last_id;
    if (
      (!gemini && payload.has_more !== true) ||
      typeof cursor !== 'string' ||
      !cursor ||
      cursor.length > 4096 ||
      seen.has(cursor)
    )
      throw new ApplicationError('unavailable', 'Invalid model catalog pagination');
    seen.add(cursor);
    url.searchParams.set(gemini ? 'pageToken' : 'after_id', cursor);
  }
  throw new ApplicationError('too_large', 'Too many model catalog pages');
}

export function completionRequest(
  endpoint: ModelProviderEndpoint,
  model: string,
  prompt: string,
  limit: number,
) {
  const { protocol, baseUrl } = normalizeEndpoint(endpoint);
  const messages = [{ role: 'user', content: prompt }];
  switch (protocol) {
    case 'responses':
      return {
        url: new URL(baseUrl + '/responses'),
        body: { model, stream: false, store: false, input: messages, max_output_tokens: limit },
      };
    case 'chat-completions':
      return {
        url: new URL(baseUrl + '/chat/completions'),
        body: { model, stream: false, messages, max_tokens: limit },
      };
    case 'anthropic-messages':
      return {
        url: new URL(baseUrl + '/v1/messages'),
        body: { model, messages, max_tokens: limit },
      };
    case 'gemini':
      return {
        url: new URL(baseUrl + '/v1beta/models/' + encodeURIComponent(model) + ':generateContent'),
        body: {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: limit },
        },
      };
  }
}

export function completionText(protocol: RuntimeModelProtocol, value: unknown): string {
  const invalid = () => new ApplicationError('unavailable', 'model_invalid_response');
  if (protocol === 'anthropic-messages') {
    const result = z
      .object({
        stop_reason: z.enum(['end_turn', 'stop_sequence']),
        content: z.array(
          z.discriminatedUnion('type', [
            z.object({ type: z.literal('text'), text: z.string() }),
            z.object({ type: z.literal('thinking') }),
            z.object({ type: z.literal('redacted_thinking') }),
          ]),
        ),
      })
      .safeParse(value);
    if (!result.success) throw invalid();
    const text = result.data.content
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('');
    if (!text) throw invalid();
    return text;
  }
  if (protocol === 'gemini') {
    const result = z
      .object({
        candidates: z
          .array(
            z.object({
              finishReason: z.literal('STOP'),
              content: z.object({
                parts: z.array(z.object({ text: z.string(), thought: z.boolean().optional() })),
              }),
            }),
          )
          .length(1),
      })
      .safeParse(value);
    if (!result.success) throw invalid();
    const text = result.data.candidates[0]!.content.parts.filter((p) => !p.thought)
      .map((p) => p.text)
      .join('');
    if (!text) throw invalid();
    return text;
  }
  if (protocol === 'responses') {
    const parsed = z
      .object({
        status: z.literal('completed'),
        output: z.array(
          z.object({
            type: z.string(),
            content: z
              .array(z.object({ type: z.string(), text: z.string().optional() }))
              .optional(),
          }),
        ),
      })
      .safeParse(value);
    if (
      !parsed.success ||
      parsed.data.output.some((item) => !['message', 'reasoning'].includes(item.type))
    )
      throw new ApplicationError('unavailable', 'model_invalid_response');
    const parts = parsed.data.output
      .filter((item) => item.type === 'message')
      .flatMap((item) => item.content ?? []);
    if (parts.some((item) => item.type !== 'output_text'))
      throw new ApplicationError('unavailable', 'model_invalid_response');
    const text = parts.map((item) => item.text ?? '').join('');
    if (!text) throw new ApplicationError('unavailable', 'model_invalid_response');
    return text;
  }
  // Reasoning models can spend the whole output budget before answering; name that case.
  if (
    z
      .object({ choices: z.array(z.object({ finish_reason: z.literal('length') })).min(1) })
      .safeParse(value).success
  )
    throw new ApplicationError('unavailable', 'model_output_truncated');
  const parsed = z
    .object({
      choices: z
        .array(
          z.object({
            finish_reason: z.literal('stop'),
            message: z.object({ content: z.string().min(1), tool_calls: z.never().optional() }),
          }),
        )
        .length(1),
    })
    .safeParse(value);
  if (!parsed.success) throw new ApplicationError('unavailable', 'model_invalid_response');
  return parsed.data.choices[0]!.message.content;
}

function upstreamBusinessError(
  value: unknown,
): { ok: false; httpStatus?: number; reason?: 'protocol' } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { ok: false, reason: 'protocol' };
  const record = value as Record<string, unknown>;
  const hasErrorFlag =
    record.success === false ||
    record.type === 'error' ||
    (record.error !== undefined && record.error !== null);
  if (!hasErrorFlag) return undefined;
  const detail =
    record.error && typeof record.error === 'object'
      ? (record.error as Record<string, unknown>)
      : undefined;
  for (const candidate of [record.code, detail?.status, detail?.code]) {
    if (
      typeof candidate === 'number' &&
      Number.isInteger(candidate) &&
      [401, 403, 429].includes(candidate)
    )
      return { ok: false, httpStatus: candidate };
  }
  return { ok: false, reason: 'protocol' };
}

/**
 * Validates that a short connection test returned a well-formed protocol payload,
 * including reasoning models that consume the probe output budget before visible text.
 */
export function verifyProtocolProbe(
  protocol: RuntimeModelProtocol,
  value: unknown,
): { ok: true } | { ok: false; httpStatus?: number; reason?: 'protocol' } {
  const error = upstreamBusinessError(value);
  if (error) return error;
  try {
    completionText(protocol, value);
    return { ok: true };
  } catch {
    // Reasoning models may spend the short probe token budget on thinking/reasoning items.
  }
  if (protocol === 'responses') {
    const parsed = z
      .object({
        status: z.literal('incomplete'),
        incomplete_details: z.object({ reason: z.string().optional() }).nullable().optional(),
        output: z
          .array(
            z.object({
              type: z.enum(['message', 'reasoning']),
              content: z
                .array(z.object({ type: z.string(), text: z.string().optional() }))
                .optional(),
              summary: z
                .array(z.object({ type: z.string(), text: z.string().optional() }))
                .optional(),
              encrypted_content: z.string().optional(),
            }),
          )
          .min(1),
      })
      .safeParse(value);
    if (!parsed.success) return { ok: false, reason: 'protocol' };
    const reason = parsed.data.incomplete_details?.reason;
    if (reason !== undefined && reason !== 'max_output_tokens')
      return { ok: false, reason: 'protocol' };
    const hasVisibleMessage = parsed.data.output.some(
      (item) =>
        item.type === 'message' &&
        (item.content ?? []).some((part) => part.type === 'output_text' && Boolean(part.text)),
    );
    const hasReasoningContent = parsed.data.output.some(
      (item) =>
        item.type === 'reasoning' &&
        ((item.summary ?? []).some((part) => Boolean(part.text?.length)) ||
          (item.content ?? []).some((part) => Boolean(part.text?.length)) ||
          Boolean(item.encrypted_content?.length)),
    );
    const hasTokenTruncatedReasoning =
      reason === 'max_output_tokens' &&
      parsed.data.output.some((item) => item.type === 'reasoning');
    return hasVisibleMessage || hasReasoningContent || hasTokenTruncatedReasoning
      ? { ok: true }
      : { ok: false, reason: 'protocol' };
  }
  if (protocol === 'chat-completions') {
    const parsed = z
      .object({
        choices: z
          .array(
            z.object({
              finish_reason: z.literal('length'),
              message: z.object({
                content: z.string().nullable().optional(),
                reasoning_content: z.string().nullable().optional(),
                reasoning: z.string().nullable().optional(),
                reasoning_details: z.array(z.unknown()).optional(),
              }),
            }),
          )
          .min(1),
      })
      .safeParse(value);
    if (!parsed.success) return { ok: false, reason: 'protocol' };
    const message = parsed.data.choices[0]!.message;
    const hasOutput =
      Boolean(message.content?.length) ||
      Boolean(message.reasoning_content?.length) ||
      Boolean(message.reasoning?.length) ||
      Boolean(message.reasoning_details?.length);
    return hasOutput ? { ok: true } : { ok: false, reason: 'protocol' };
  }
  if (protocol === 'anthropic-messages') {
    const parsed = z
      .object({
        stop_reason: z.literal('max_tokens'),
        content: z
          .array(
            z.discriminatedUnion('type', [
              z.object({ type: z.literal('text'), text: z.string() }),
              z.object({
                type: z.literal('thinking'),
                thinking: z.string().optional(),
                signature: z.string().optional(),
              }),
              z.object({ type: z.literal('redacted_thinking') }),
            ]),
          )
          .min(1),
      })
      .safeParse(value);
    if (!parsed.success) return { ok: false, reason: 'protocol' };
    const hasOutput = parsed.data.content.some(
      (part) =>
        (part.type === 'text' && part.text.length > 0) ||
        (part.type === 'thinking' && Boolean(part.thinking?.length || part.signature?.length)) ||
        part.type === 'redacted_thinking',
    );
    return hasOutput ? { ok: true } : { ok: false, reason: 'protocol' };
  }
  if (protocol === 'gemini') {
    const parsed = z
      .object({
        candidates: z
          .array(
            z.object({
              finishReason: z.literal('MAX_TOKENS'),
              content: z
                .object({
                  parts: z.array(z.object({ text: z.string().optional() })).optional(),
                })
                .optional(),
            }),
          )
          .min(1),
        usageMetadata: z
          .object({
            thoughtsTokenCount: z.number().int().nonnegative().optional(),
            candidatesTokenCount: z.number().int().nonnegative().optional(),
          })
          .optional(),
      })
      .safeParse(value);
    if (!parsed.success) return { ok: false, reason: 'protocol' };
    const candidate = parsed.data.candidates[0]!;
    const hasText = (candidate.content?.parts ?? []).some((part) => Boolean(part.text?.length));
    const hasTokens =
      (parsed.data.usageMetadata?.thoughtsTokenCount ?? 0) > 0 ||
      (parsed.data.usageMetadata?.candidatesTokenCount ?? 0) > 0;
    return hasText || hasTokens ? { ok: true } : { ok: false, reason: 'protocol' };
  }
  return { ok: false, reason: 'protocol' };
}
