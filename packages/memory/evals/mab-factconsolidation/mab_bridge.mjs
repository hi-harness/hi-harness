import { createInterface } from 'node:readline';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { openSqliteStorage } from '../../../../plugins/storage/sqlite/dist/index.js';
import {
  createEmbeddingProvider,
  createMemoryService as openStore,
  parseMemoryConfiguration,
} from '../../dist/index.js';
import {
  createCodexMemoryModel,
  createMemoryGenerationProjection,
  createMemoryService as createGenerationService,
  memoryGenerationPrompt,
  parseMemoryGenerationOutput,
} from '../../dist/generation.js';

const SENTINEL = '@@HH_MEM@@ ';
const DEFAULT_LOCAL_EMBEDDING_ROOT =
  '/Users/jiangshuo/Library/Application Support/hiharness/embedding/69fa2f58349259bffe7f9101fb926ef3a3ae2c81c3f8f5b63cefa10eb07a19e0';

function writeResponse(payload) {
  process.stdout.write(SENTINEL + JSON.stringify(payload) + '\n');
}

function stripTrailingPeriod(text) {
  const trimmed = text.trim();
  return trimmed.endsWith('.') ? trimmed.slice(0, -1).trim() : trimmed;
}

/**
 * Faithful port of MemoryAgentBench's `parse_fact_lines`:
 * matches sequential `0.`, `1.`, ..., `N.` markers so stray numbers inside a fact survive.
 */
export function parseFactLines(context) {
  const starts = [];
  let expected = 0;
  const regex = /(\d+)\./g;
  let match;
  while ((match = regex.exec(context)) !== null) {
    if (Number(match[1]) !== expected) continue;
    starts.push(match.index + match[0].length);
    expected++;
  }
  if (!starts.length) return [];
  const facts = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    const end =
      i + 1 < starts.length ? context.lastIndexOf(`${i + 1}.`, starts[i + 1]) : context.length;
    const body = stripTrailingPeriod(context.slice(start, end));
    if (body) facts.push(`${i}. ${body}.`);
  }
  return facts;
}

function buildOpenAiMemoryModel(config, usageStats) {
  const endpoint = config.endpoint;
  const apiKey = config.apiKey;
  const modelName = config.model;
  const contextWindow = config.contextWindow ?? 128_000;
  const maxOutputTokens = config.maxOutputTokens ?? 8192;
  const timeoutMs = config.timeoutMs ?? 180_000;
  return {
    model: modelName,
    contextWindow,
    async generate(_context, request, callOptions) {
      if (!apiKey) throw new Error('missing_llm_api_key');
      const prompt = memoryGenerationPrompt(request);
      const started = performance.now();
      let lastErr;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const timeout = AbortSignal.timeout(timeoutMs);
          const signal = callOptions?.signal
            ? AbortSignal.any([callOptions.signal, timeout])
            : timeout;
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model: modelName,
              temperature: 0,
              max_tokens: maxOutputTokens,
              messages: [{ role: 'user', content: prompt }],
            }),
            signal,
          });
          if (!res.ok) {
            const txt = await res.text().catch(() => '');
            if ((res.status === 429 || res.status >= 500) && attempt < 3) {
              await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
              continue;
            }
            throw new Error(`llm_http_${res.status}:${txt.slice(0, 200)}`);
          }
          const json = await res.json();
          const content = json?.choices?.[0]?.message?.content;
          if (typeof content !== 'string') throw new Error('llm_empty_content');
          const inputTokens = json?.usage?.prompt_tokens ?? 0;
          const outputTokens = json?.usage?.completion_tokens ?? 0;
          const cachedInputTokens = json?.usage?.prompt_tokens_details?.cached_tokens ?? 0;
          usageStats.calls += 1;
          usageStats.inputTokens += inputTokens;
          usageStats.outputTokens += outputTokens;
          usageStats.cachedInputTokens += cachedInputTokens;
          usageStats.llmElapsedMs += performance.now() - started;
          return {
            output: parseMemoryGenerationOutput(content),
            inputTokens,
            outputTokens,
            cachedInputTokens,
          };
        } catch (err) {
          lastErr = err;
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
            continue;
          }
        }
      }
      throw lastErr;
    },
  };
}

function buildCodexCliMemoryModel(config, usageStats) {
  const inner = createCodexMemoryModel({
    ...(config.model ? { model: config.model } : {}),
    contextWindow: config.contextWindow ?? 128_000,
    timeoutMs: config.timeoutMs ?? 180_000,
  });
  return {
    model: inner.model,
    contextWindow: inner.contextWindow,
    inputTokenReserve: inner.inputTokenReserve,
    async generate(context, request, callOptions) {
      const started = performance.now();
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await inner.generate(context, request, callOptions);
          usageStats.calls += 1;
          usageStats.inputTokens += res.inputTokens ?? 0;
          usageStats.outputTokens += res.outputTokens ?? 0;
          usageStats.cachedInputTokens += res.cachedInputTokens ?? 0;
          usageStats.llmElapsedMs += performance.now() - started;
          return res;
        } catch (err) {
          lastErr = err;
          if (attempt < 2) {
            usageStats.retries += 1;
            await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
            continue;
          }
        }
      }
      throw lastErr;
    },
  };
}

/**
 * Deterministic offline mock model for zero-cost integration tests:
 * extracts `X <rel> Y` stems and automatically emits `conflict` against any matching stem in `existing_memories`.
 */
export function buildMockMemoryModel(usageStats) {
  function factStem(text) {
    const clean = text
      .replace(/^\d+\.\s*/, '')
      .replace(/\.$/, '')
      .trim();
    const patterns = [
      /^(.*?\bwas born in the city of)\s+(.+)$/i,
      /^(.*?\bdied in the city of)\s+(.+)$/i,
      /^(.*?\bis a citizen of)\s+(.+)$/i,
      /^(.*?\bis married to)\s+(.+)$/i,
      /^(.*?\bis affiliated with the religion of)\s+(.+)$/i,
      /^(.*?\bwas founded by)\s+(.+)$/i,
      /^(.*?\bwas founded in the city of)\s+(.+)$/i,
      /^(.*?\bwas created in the country of)\s+(.+)$/i,
      /^(.*?\bis associated with the sport of)\s+(.+)$/i,
      /^(.*?\bplays the position of)\s+(.+)$/i,
      /^(.*?\bworks in the field of)\s+(.+)$/i,
      /^(.*?\bis located in the continent of)\s+(.+)$/i,
      /^(.*?\bis located in the city of)\s+(.+)$/i,
      /^(The capital of .*? is)\s+(.+)$/i,
      /^(The author of .*? is)\s+(.+)$/i,
      /^(The name of the current head of state in .*? is)\s+(.+)$/i,
    ];
    for (const pattern of patterns) {
      const m = pattern.exec(clean);
      if (m) return { stem: m[1].toLowerCase(), value: m[2] };
    }
    return null;
  }

  return {
    model: 'mock-factconsolidation',
    contextWindow: 128_000,
    async generate(_context, request) {
      usageStats.calls += 1;
      const existing = request.existingContext?.memories ?? [];
      const existingByStem = new Map();
      for (const m of existing) {
        const parsed = factStem(m.content);
        if (!parsed) continue;
        const list = existingByStem.get(parsed.stem) ?? [];
        list.push(m);
        existingByStem.set(parsed.stem, list);
      }
      const ops = [];
      const updateTime = request.environment.now.slice(0, 19).replace('T', ' ');
      for (const session of request.sessions) {
        const lines = session.text
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        for (const line of lines) {
          const parsed = factStem(line);
          const targets = parsed ? (existingByStem.get(parsed.stem) ?? []) : [];
          const cleanLine = line.replace(/^\d+\.\s*/, '');
          ops.push({
            type: 'add',
            memory_type: 'observation',
            title: cleanLine.slice(0, 20),
            description: cleanLine.slice(0, 150),
            content: line,
            confidence: 0.9,
            edit_target: null,
            global: false,
            target: targets.map((t) => ({
              memory_path: `${t.memoryId.replaceAll(':', '-')}.md`,
              type: 'conflict',
              global: false,
            })),
            occur_date: null,
            valid_to: null,
            update_time: updateTime,
            evidence: [{ sourceId: session.sourceId, quote: line }],
          });
        }
      }
      return { output: ops, inputTokens: 0, outputTokens: 0 };
    },
  };
}

export class BridgeSession {
  constructor() {
    this.initialized = false;
    this.chunks = [];
    this.flushed = false;
    this.traces = { c4a: [], c4b: [], c4c: [] };
    this.usage = {
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      retries: 0,
      failedBatches: 0,
      llmElapsedMs: 0,
      writes: { batches: 0, created: 0, updated: 0, reused: 0, filtered: 0, facts: 0 },
    };
  }

  async init(params = {}) {
    if (this.initialized) await this.close();
    this.params = params;
    this.preRecallMode = params.preRecallMode ?? 'hybrid';
    this.preRecallLimit = params.preRecallLimit ?? 12;
    this.timestampMode = params.timestampMode ?? 'logical_day';
    this.disableAgeWeight = params.disableAgeWeight ?? true;
    this.batchSize = params.batchSize ?? 12;
    this.messagesPerBatch = params.messagesPerBatch ?? 4;
    this.baseTimeMs = Date.parse(params.baseTime ?? '2026-01-01T00:00:00.000Z');
    this.logicalStepIndex = 0;

    this.keepStoreDir = Boolean(params.storeDir);
    if (params.storeDir) {
      this.rootDir = resolve(params.storeDir);
      await mkdir(this.rootDir, { recursive: true });
    } else {
      this.rootDir = await mkdtemp(join(tmpdir(), 'hh-mab-'));
    }

    const storageRaw = await openSqliteStorage({ dataRoot: this.rootDir });
    this.storage = {
      ...storageRaw,
      memory: storageRaw.memory.documents,
      recentMemory: storageRaw.memory.recent,
      recentJsonl: storageRaw.memory.recentJsonl,
    };

    const embeddingMode = params.embeddingMode ?? 'local-onnx';
    const embeddingRoot = params.embeddingArtifactDir ?? DEFAULT_LOCAL_EMBEDDING_ROOT;
    let embeddingProvider;
    let memoryConfigObj = {
      enabled: true,
      graph: { enabled: false },
      rerank: { enabled: true },
      retrieval: {
        candidateMultiplier: 3,
        maxCandidatesPerChannel: 150,
        maxChunksPerMemory: 3,
        noiseFilter: true,
      },
    };

    if (
      embeddingMode === 'local-onnx' &&
      existsSync(join(embeddingRoot, 'model', 'memory-model.json'))
    ) {
      const embeddingConfig = {
        provider: 'local-onnx',
        model: 'towing/gte-small-zh',
        artifactPath: join(embeddingRoot, 'model'),
        dtype: 'q8',
        dimensions: 512,
      };
      memoryConfigObj.embedding = embeddingConfig;
      embeddingProvider = await createEmbeddingProvider(embeddingConfig, undefined, {
        localRuntime: pathToFileURL(
          join(
            embeddingRoot,
            'node_modules/@huggingface/transformers/dist/transformers.node.min.mjs',
          ),
        ),
      });
    }

    const parsedConfig = parseMemoryConfiguration(memoryConfigObj, this.rootDir, {});
    parsedConfig.retrieval.disableAgeWeight = this.disableAgeWeight;
    parsedConfig.rerank = { enabled: false, maxCandidates: 40, maxContentChars: 24000 };

    this.store = await openStore({
      storage: this.storage.memory,
      config: parsedConfig,
      ...(embeddingProvider ? { embedding: embeddingProvider } : {}),
      onRecallTrace: (trace) => {
        if (trace.requestId.startsWith('query-')) this.traces.c4c.push(trace);
      },
    });
    this.projection = createMemoryGenerationProjection(this.storage, this.store);

    const llmMode = params.llmMode ?? (process.env.MAB_LLM_MODE || 'openai-compatible');
    const model =
      llmMode === 'mock'
        ? buildMockMemoryModel(this.usage)
        : llmMode === 'codex-cli'
          ? buildCodexCliMemoryModel(
              {
                model: params.llmModel ?? process.env.MAB_CODEX_MODEL,
                contextWindow: params.contextWindow ?? 128_000,
              },
              this.usage,
            )
          : buildOpenAiMemoryModel(
              {
                endpoint:
                  params.llmEndpoint ??
                  process.env.MAB_LLM_ENDPOINT ??
                  'https://api.openai.com/v1/chat/completions',
                apiKey:
                  params.llmApiKey ?? process.env.MAB_LLM_API_KEY ?? process.env.OPENAI_API_KEY,
                model: params.llmModel ?? process.env.MAB_LLM_MODEL ?? 'gpt-4o-mini',
                contextWindow: params.contextWindow ?? 128_000,
                maxOutputTokens: params.maxOutputTokens ?? 8192,
              },
              this.usage,
            );

    this.generation = createGenerationService(this.storage, model, {
      recallProjection: this.projection,
      preRecallMode: this.preRecallMode,
      preRecallLimit: this.preRecallLimit,
      now: () => this.currentTimeMs(),
      onTrace: (event) => {
        if (event.stage === 'C4a') this.traces.c4a.push(event);
        else if (event.stage === 'C4b') this.traces.c4b.push(event);
      },
    });

    this.context = {
      scope: {
        tenantId: 'mab',
        accountId: params.contextId ?? 'default',
        agentId: params.contextId ?? 'default',
      },
      principalId: 'mab-eval',
      requestId: 'mab-init',
      traceId: 'mab-init',
    };
    this.initialized = true;
    return {
      ok: true,
      storeDir: this.rootDir,
      embedding: embeddingProvider ? embeddingProvider.model : 'disabled',
      preRecallMode: this.preRecallMode,
      preRecallLimit: this.preRecallLimit,
      timestampMode: this.timestampMode,
      disableAgeWeight: this.disableAgeWeight,
    };
  }

  currentTimeMs() {
    const stepMs = this.timestampMode === 'logical_day' ? 86_400_000 : 1000;
    return this.baseTimeMs + this.logicalStepIndex * stepMs;
  }

  memorize(chunk) {
    this.chunks.push(chunk);
    return { ok: true, bufferedChunks: this.chunks.length };
  }

  async waitForVectors() {
    while (true) {
      const s = await this.store.status(this.context);
      if (s.embedding?.state !== 'rebuilding') break;
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  async flush() {
    if (this.flushed) return { ok: true, reused: true, usage: this.usage };
    const facts = parseFactLines(this.chunks.join('\n'));
    this.usage.writes.facts = facts.length;

    const batchSize = Math.max(1, this.batchSize);
    const msgsPerBatch = Math.max(1, Math.min(this.messagesPerBatch, batchSize));

    for (let start = 0; start < facts.length; start += batchSize) {
      const slice = facts.slice(start, start + batchSize);
      this.logicalStepIndex += 1;
      const batchTs = new Date(this.currentTimeMs()).toISOString();
      const perMsg = Math.ceil(slice.length / msgsPerBatch);
      const messages = [];
      for (let m = 0; m < slice.length; m += perMsg) {
        const groupText = slice.slice(m, m + perMsg).join('\n');
        const firstFactId = /^(\d+)\./.exec(slice[m])?.[1] ?? `${start + m}`;
        messages.push({
          sourceId: `fact:${start + m}:${firstFactId}`,
          sourceTime: batchTs,
          receivedAt: batchTs,
          timezone: 'UTC',
          role: 'user',
          origin: 'session',
          preferenceEligible: true,
          text: groupText,
        });
      }
      const reqCtx = {
        ...this.context,
        requestId: `write-${start}`,
        traceId: `write-${start}`,
      };
      let result;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          result = await this.generation.generate(reqCtx, {
            environment: {
              now: batchTs,
              timezone: 'UTC',
              user: 'Preserve English wording and leading fact serial numbers (e.g. "125.") in memory content.',
              goals: [],
            },
            events: [],
            sessions: [{ conversationId: 'mab-facts', messages }],
          });
          break;
        } catch (err) {
          if (attempt < 2) {
            this.usage.retries += 1;
            continue;
          }
          this.usage.failedBatches += 1;
          process.stderr.write(
            `Batch start=${start} failed after retries: ${err?.message ?? err}\n`,
          );
          result = null;
        }
      }
      if (!result) continue;
      await this.projection.flush(reqCtx);
      await this.waitForVectors();
      this.usage.writes.batches += result.batches;
      this.usage.writes.created += result.created;
      this.usage.writes.updated += result.updated ?? 0;
      this.usage.writes.reused += result.reused;
      this.usage.writes.filtered += result.filtered;
    }
    this.flushed = true;
    return { ok: true, usage: this.usage };
  }

  async query(params) {
    if (!this.flushed) await this.flush();
    const queryText = params.query;
    const topK = params.topK ?? 10;
    const order = params.order ?? 'chronological';
    const nowIso = new Date(this.currentTimeMs() + 1000).toISOString();
    const reqCtx = {
      ...this.context,
      requestId: `query-${params.queryId ?? 'q'}`,
      traceId: `query-${params.queryId ?? 'q'}`,
    };
    const started = performance.now();
    const result = await this.store.recall(reqCtx, {
      query: queryText,
      mode: 'hybrid',
      includeGraph: false,
      rerank: false,
      topK,
      maxContentChars: params.maxContentChars ?? 16_000,
      now: nowIso,
    });
    const recallMs = performance.now() - started;

    const items = [...result.items];
    if (order === 'chronological') {
      items.sort((a, b) => {
        const ta = Date.parse(a.source?.occurredAt ?? '') || 0;
        const tb = Date.parse(b.source?.occurredAt ?? '') || 0;
        return ta - tb || a.memoryId.localeCompare(b.memoryId);
      });
    }

    const contents = items.map((item) => item.content);
    const c4cTrace = this.traces.c4c.at(-1) ?? null;
    return {
      ok: true,
      contents,
      items: items.map((item) => ({
        memoryId: item.memoryId,
        content: item.content,
        rankScore: item.rankScore,
        matchedBy: item.matchedBy,
        occurredAt: item.source?.occurredAt ?? null,
      })),
      channels: result.channels,
      recallMs,
      c4cTrace,
    };
  }

  async stats() {
    const active = await this.generation.search(this.context, { limit: 200 });
    return {
      ok: true,
      usage: this.usage,
      activeMemoryTotal: active.total,
      traces: this.traces,
    };
  }

  async close() {
    if (!this.initialized) return { ok: true };
    this.initialized = false;
    await this.store?.close();
    await this.storage?.close();
    if (!this.keepStoreDir && this.rootDir) {
      await rm(this.rootDir, { recursive: true, force: true }).catch(() => {});
    }
    return { ok: true };
  }
}

async function main() {
  const session = new BridgeSession();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const cmd = JSON.parse(trimmed);
      let res;
      if (cmd.op === 'init') res = await session.init(cmd);
      else if (cmd.op === 'memorize') res = session.memorize(cmd.chunk ?? '');
      else if (cmd.op === 'flush') res = await session.flush();
      else if (cmd.op === 'query') res = await session.query(cmd);
      else if (cmd.op === 'stats') res = await session.stats();
      else if (cmd.op === 'close') {
        res = await session.close();
        writeResponse(res);
        break;
      } else {
        throw new Error(`unknown_op:${cmd.op}`);
      }
      writeResponse(res);
    } catch (err) {
      writeResponse({
        ok: false,
        error: err instanceof Error ? (err.stack ?? err.message) : String(err),
      });
    }
  }
  await session.close();
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(String(err?.stack ?? err) + '\n');
    process.exit(1);
  });
}
