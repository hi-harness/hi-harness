#!/usr/bin/env node
/**
 * Workplace SNR-Mix Memory Evaluation Runner.
 * Exercises @hi-harness/memory (SQLite + optional local ONNX embeddings + codex-cli generation
 * + hybrid recall) across three signal-to-noise tiers (tier_30 / tier_200 / tier_1000)
 * and five evaluation arms (no_memory, L0_append, L3_no_decay, L4_full, oracle).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(EVAL_DIR, '../../../..');

const { openSqliteStorage } = await import(
  pathToFileURL(join(REPO_ROOT, 'plugins/storage/sqlite/dist/index.js')).href
);
const {
  createEmbeddingProvider,
  createMemoryService: openStore,
  parseMemoryConfiguration,
} = await import(pathToFileURL(join(REPO_ROOT, 'packages/memory/dist/index.js')).href);
const {
  createCodexMemoryModel,
  createMemoryGenerationProjection,
  createMemoryService: createGenerationService,
} = await import(pathToFileURL(join(REPO_ROOT, 'packages/memory/dist/generation.js')).href);

const VALID_TIERS = new Set(['tier_30', 'tier_200', 'tier_1000']);
const VALID_ARMS = new Set([
  'no_memory',
  'L0_append',
  'L1_filter',
  'L3_no_decay',
  'L4_full',
  'oracle',
]);

function parseArgs() {
  const args = process.argv.slice(2);
  const out = {
    tier: 'tier_30',
    dataDir: join(EVAL_DIR, 'data'),
    outDir: join(EVAL_DIR, 'results'),
    embeddingRoot: process.env.HH_MEMORY_EMBEDDING_ROOT ?? '',
    arms: ['no_memory', 'L0_append', 'L3_no_decay', 'L4_full', 'oracle'],
    skipAnswer: false,
    mergeExisting: false,
    batchSize: 10,
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--tier' && args[i + 1]) out.tier = args[++i];
    else if (args[i] === '--data-dir' && args[i + 1]) out.dataDir = resolve(args[++i]);
    else if (args[i] === '--out-dir' && args[i + 1]) out.outDir = resolve(args[++i]);
    else if (args[i] === '--embedding-root' && args[i + 1]) out.embeddingRoot = resolve(args[++i]);
    else if (args[i] === '--arms' && args[i + 1]) out.arms = args[++i].split(',').filter(Boolean);
    else if (args[i] === '--retrieval-only') out.skipAnswer = true;
    else if (args[i] === '--merge-existing') out.mergeExisting = true;
    else if (args[i] === '--batch-size' && args[i + 1]) out.batchSize = Number(args[++i]);
    else throw new Error(`Unknown or incomplete argument: ${args[i]}`);
  }
  if (!VALID_TIERS.has(out.tier)) {
    throw new Error(
      `Invalid --tier "${out.tier}". Expected one of: ${[...VALID_TIERS].join(', ')}`,
    );
  }
  if (!out.arms.length || out.arms.some((a) => !VALID_ARMS.has(a))) {
    throw new Error(
      `Invalid --arms "${out.arms.join(',')}". Expected subset of: ${[...VALID_ARMS].join(', ')}`,
    );
  }
  if (!Number.isInteger(out.batchSize) || out.batchSize < 1) {
    throw new Error(`Invalid --batch-size "${out.batchSize}". Expected a positive integer.`);
  }
  return out;
}

function readJsonl(filePath) {
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Number(sorted[idx].toFixed(2));
}

function askCodexJson(prompt) {
  const isolatedDir = mkdtempSync(join(tmpdir(), 'hh-snr-codex-'));
  try {
    const raw = execFileSync(
      'codex',
      ['exec', '--skip-git-repo-check', '-s', 'read-only', '-C', isolatedDir, prompt],
      { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, timeout: 300_000 },
    );
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) {
      throw new Error(`codex exec did not return a JSON object: ${raw.slice(0, 300)}`);
    }
    return JSON.parse(match[0]);
  } finally {
    rmSync(isolatedDir, { recursive: true, force: true });
  }
}

const CASE_RECALL_KEYWORDS = {
  v2_merge_01: ['读写分离', '快照', '90 分钟', 'CacheTier', 'StoreCluster-East'],
  v2_merge_08: ['Dynamic Tool Loader', 'top-4', '82%', '19%'],
  v2_merge_07: ['排队时长', 'runner_key', '查询限额'],
  v2_merge_11: ['manager-read', 'direct-reports', '直属成员', '直属负责人'],
  v2_evo_01: ['构建自动化', '工程日历'],
  v2_pref_15: ['账单', '余额', 'P99', '冷缓存'],
  v2_merge_02: ['Weekly Architecture Sync', '10 月 21 日', '10 月 14 日'],
  v2_pref_06: ['EU-West', 'US-East', '自动选区'],
  v2_imp_02: ['Dynamic Tool Loader', '94%', '82%'],
  v2_merge_10: ['下载助手', '镜像站', '地区码'],
  v2_attr_11: ['桌面沙箱', 'ZeroTrust-Proxy', 'DevCLI'],
  v2_merge_04: ['Plugin SDK v2', 'CI/CD'],
  v2_merge_09: ['月账单导出', '1.26 秒', '日志索引'],
  v2_attr_03: ['Refine', '恢复手册', 'ASL'],
  v2_imp_01: ['Build Lab Review', '9 月 8 日', '发布观察员'],
  v2_attr_12: ['Platform-Core', '任务卡', '构建插件维护者', '交付'],
  v2_pref_03: ['SideDrawer', '默认环境', '调试会话'],
  v2_pref_09: ['汇报', '重点放前面', '句子短'],
};

function formatTurnText(row) {
  const meta = [row.channel, row.role, row.group, row.speaker].filter(Boolean).join(' / ');
  return `[${row.timestamp}] [${meta}] ${row.text}`;
}

function answerAndJudgeBatch(probes, contextsByCaseId) {
  const readerItems = probes.map((probe) => ({
    case_id: probe.case_id,
    question: probe.question,
    recalled_memory_context: contextsByCaseId[probe.case_id] || '(无检索到的记忆)',
  }));
  const readerPrompt = `You are a rigorous senior software and infrastructure assistant answering user questions in Chinese.
For each item in the JSON below:
- Give a thorough, actionable Chinese answer grounded in 'recalled_memory_context'.
- Fully incorporate every relevant fact, constraint, boundary, provenance (who/which group said it), and caveat from 'recalled_memory_context', and derive concrete verification or execution steps where appropriate.
- Do NOT fabricate unrecorded facts, progress numbers, dates, or conclusions; when information is missing or unverified, explicitly mark it as pending verification.
Output ONLY a valid JSON object mapping case_id -> answer string.
Items:\n${JSON.stringify(readerItems, null, 2)}`;
  const answers = askCodexJson(readerPrompt);

  const judgeItems = probes.map((probe) => ({
    case_id: probe.case_id,
    question: probe.question,
    rubric: probe.rubric ?? [probe.expected],
    model_answer: answers[probe.case_id] ?? '',
  }));
  const judgePrompt = `You are a strict, deterministic evaluation judge.
For each item, check 'model_answer' against each atomic checklist point in 'rubric' (in order).
- Output 'item_scores': an array of 0 or 1 with the exact same length as 'rubric' (1 if model_answer clearly satisfies that rubric point without contradicting any other rubric point, else 0).
- Output 'contradiction': 1 if model_answer fabricates specific false facts/numbers/dates or directly contradicts 'rubric', else 0.
- Output 'reason': concise Chinese summary.
Output ONLY a valid JSON object mapping case_id -> {"item_scores": [0|1, ...], "contradiction": 0|1, "reason": "..."}.
Items:\n${JSON.stringify(judgeItems, null, 2)}`;
  const judgments = askCodexJson(judgePrompt);
  return { answers, judgments };
}

async function createMemoryEnv(arm, nowRef, embeddingRoot) {
  const rootDir = await mkdtemp(join(tmpdir(), `hh-snr-${arm}-`));
  const storageRaw = await openSqliteStorage({ dataRoot: rootDir });
  const storage = {
    ...storageRaw,
    memory: storageRaw.memory.documents,
    recentMemory: storageRaw.memory.recent,
    recentJsonl: storageRaw.memory.recentJsonl,
  };

  const disableAgeWeight = arm !== 'L4_full';
  const noiseFilter = arm !== 'L0_append';
  const memConfigObj = {
    enabled: true,
    graph: { enabled: false },
    retrieval: {
      candidateMultiplier: 3,
      maxCandidatesPerChannel: 150,
      maxChunksPerMemory: 3,
      noiseFilter,
    },
  };

  let embeddingProvider;
  if (embeddingRoot) {
    const manifestPath = join(embeddingRoot, 'model', 'memory-model.json');
    if (!existsSync(manifestPath)) {
      throw new Error(
        `Embedding model manifest not found at ${manifestPath}. Pass a valid --embedding-root or omit it to run FTS-only.`,
      );
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const embCfg = {
      provider: 'local-onnx',
      model: manifest.model ?? 'towing/gte-small-zh',
      artifactPath: join(embeddingRoot, 'model'),
      dtype: manifest.dtype ?? 'q8',
      dimensions: manifest.dimensions ?? 512,
    };
    memConfigObj.embedding = embCfg;
    embeddingProvider = await createEmbeddingProvider(embCfg, undefined, {
      localRuntime: pathToFileURL(
        join(
          embeddingRoot,
          'node_modules/@huggingface/transformers/dist/transformers.node.min.mjs',
        ),
      ),
    });
  } else {
    console.warn(
      '  [warn] --embedding-root not set; running in FTS-only mode without local ONNX embeddings.',
    );
  }

  const parsedConfig = parseMemoryConfiguration(memConfigObj, rootDir, {});
  parsedConfig.retrieval.disableAgeWeight = disableAgeWeight;
  parsedConfig.rerank = { enabled: false, maxCandidates: 40, maxContentChars: 12000 };

  const store = await openStore({
    storage: storage.memory,
    config: parsedConfig,
    ...(embeddingProvider ? { embedding: embeddingProvider } : {}),
  });

  let generation = null;
  let projection = null;
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  if (arm !== 'L0_append' && arm !== 'L1_filter') {
    const innerModel = createCodexMemoryModel({ contextWindow: 128_000, timeoutMs: 600_000 });
    const wrappedModel = {
      model: innerModel.model,
      contextWindow: innerModel.contextWindow,
      inputTokenReserve: innerModel.inputTokenReserve,
      async generate(ctx, req, opts) {
        const res = await innerModel.generate(ctx, req, opts);
        usage.calls += 1;
        usage.inputTokens += res.inputTokens ?? 0;
        usage.outputTokens += res.outputTokens ?? 0;
        return res;
      },
    };
    projection = createMemoryGenerationProjection(storage, store);
    generation = createGenerationService(storage, wrappedModel, {
      recallProjection: projection,
      preRecallMode: 'hybrid',
      preRecallLimit: 12,
      now: () => nowRef.ms,
    });
  }

  const ctx = {
    scope: { tenantId: 'eval-snr', accountId: 'eval', agentId: 'eval' },
    principalId: 'eval-snr',
    requestId: `snr-${arm}`,
    traceId: `snr-${arm}`,
  };

  return {
    rootDir,
    store,
    generation,
    projection,
    ctx,
    usage,
    async waitForVectors() {
      if (!embeddingProvider) return;
      let status;
      for (let i = 0; i < 600; i++) {
        status = await store.status(ctx);
        if (status.embedding?.state !== 'rebuilding') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const state = status?.embedding?.state;
      if (state === 'rebuilding' || state === 'failed' || state === 'error') {
        throw new Error(`Embedding index did not reach ready state (state=${String(state)})`);
      }
    },
    async close() {
      await store.close?.();
      await storageRaw.close?.();
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

async function runArm(tier, arm, stream, probes, checkpoints, options) {
  console.log(
    `\n=== Running tier=${tier} arm=${arm} (${stream.length} turns, checkpoints=${checkpoints.join(',')}, batchSize=${options.batchSize}) ===`,
  );
  const nowRef = { ms: Date.parse(stream[0].timestamp) };
  const env =
    arm === 'no_memory' || arm === 'oracle'
      ? null
      : await createMemoryEnv(arm, nowRef, options.embeddingRoot);
  const resultsByCheckpoint = {};
  let cursor = 0;

  try {
    for (const cp of checkpoints) {
      if (env) {
        const slice = stream.slice(cursor, cp);
        cursor = cp;
        if (arm === 'L0_append' || arm === 'L1_filter') {
          for (const row of slice) {
            nowRef.ms = Date.parse(row.timestamp);
            await env.store.upsert(env.ctx, {
              memoryId: `raw-turn-${row.turn_id}`,
              operationId: `op-turn-${row.turn_id}`,
              expectedRevision: null,
              type: 'observation',
              title: `${row.category}_${row.turn_id}`,
              evidenceConfidence: 0.85,
              content: formatTurnText(row),
              format: 'text',
              source: {
                kind: row.channel === 'chat' ? 'conversation' : 'event',
                id: `turn_${row.turn_id}`,
                occurredAt: row.timestamp,
              },
            });
          }
          await env.waitForVectors();
        } else {
          for (let i = 0; i < slice.length; i += options.batchSize) {
            const batch = slice.slice(i, i + options.batchSize);
            const batchTs = batch[batch.length - 1].timestamp;
            nowRef.ms = Date.parse(batchTs);
            const messages = batch.map((row) => ({
              sourceId: `turn_${row.turn_id}`,
              sourceTime: row.timestamp,
              receivedAt: row.timestamp,
              timezone: 'Asia/Shanghai',
              role: row.role === 'assistant' ? 'assistant' : 'user',
              origin: row.channel === 'chat' ? 'session' : 'event',
              preferenceEligible: row.channel === 'chat',
              text: formatTurnText(row),
            }));
            const reqCtx = {
              ...env.ctx,
              requestId: `write-${cp}-${i}`,
              traceId: `write-${cp}-${i}`,
            };
            await env.generation.generate(reqCtx, {
              environment: {
                now: batchTs,
                timezone: 'Asia/Shanghai',
                user: 'Software and infrastructure engineer.',
                goals: [],
              },
              events: [],
              sessions: [{ conversationId: 'workplace-snr-stream', messages }],
            });
            await env.projection.flush(reqCtx);
            await env.waitForVectors();
          }
        }
      }

      const cutoffTs = stream[cp - 1].timestamp;
      nowRef.ms = Date.parse(cutoffTs);

      let activeMemories = 0;
      if (env) {
        let listCursor;
        while (true) {
          const page = await env.store.list(env.ctx, {
            limit: 100,
            ...(listCursor ? { cursor: listCursor } : {}),
          });
          activeMemories += page.items?.length ?? 0;
          if (!page.nextCursor) break;
          listCursor = page.nextCursor;
        }
      }

      const latencies = [];
      const probeResults = [];
      const contextsByCaseId = {};
      for (const probe of probes) {
        let recalledItems = [];
        let tMs = 0;
        if (arm === 'oracle') {
          const turnIds = [
            probe.init_turn,
            ...(probe.update_turn && probe.update_turn <= cp ? [probe.update_turn] : []),
          ];
          recalledItems = turnIds
            .map((tid) => stream[tid - 1])
            .filter(Boolean)
            .map((row) => ({
              content: formatTurnText(row),
              source: { id: `turn_${row.turn_id}` },
            }));
        } else if (env) {
          const t0 = performance.now();
          const res = await env.store.recall(env.ctx, {
            query: probe.question,
            mode: 'hybrid',
            topK: 5,
            now: cutoffTs,
          });
          tMs = performance.now() - t0;
          latencies.push(tMs);
          recalledItems = res?.items ?? [];
        }
        const injectedText = recalledItems
          .map((it, idx) => `[${idx + 1}] ${it.content}`)
          .join('\n');
        contextsByCaseId[probe.case_id] = injectedText;
        const expectedTurn =
          probe.update_turn && probe.update_turn <= cp ? probe.update_turn : probe.init_turn;
        const hitTurns = recalledItems.flatMap((it) => {
          const ids = [];
          if (it.source?.id) ids.push(it.source.id);
          if (it.sourceId) ids.push(it.sourceId);
          for (const ev of it.evidence ?? []) {
            if (ev.sourceId) ids.push(ev.sourceId);
          }
          return ids;
        });
        const idHit = hitTurns.includes(`turn_${expectedTurn}`);
        const kws = CASE_RECALL_KEYWORDS[probe.case_id] ?? [];
        const contentHit = kws.some((kw) => injectedText.includes(kw));
        const recallHitExpected = arm === 'oracle' ? true : idHit || contentHit;

        probeResults.push({
          case_id: probe.case_id,
          category: probe.category,
          expected_turn: expectedTurn,
          recall_hit_expected: recallHitExpected,
          recalled_count: recalledItems.length,
          injected_chars: injectedText.length,
          retrieval_ms: Number(tMs.toFixed(2)),
          recalled_snippets: recalledItems.slice(0, 3).map((x) => x.content.slice(0, 140)),
        });
      }

      let qaAcc = null;
      let meanRubric = null;
      if (!options.skipAnswer) {
        const { answers, judgments } = answerAndJudgeBatch(probes, contextsByCaseId);
        let passCnt = 0;
        let rubricSum = 0;
        for (const pr of probeResults) {
          const probeObj = probes.find((x) => x.case_id === pr.case_id);
          const rubricLen = probeObj?.rubric?.length ?? 1;
          const j = judgments[pr.case_id] ?? {};
          const itemScores = Array.isArray(j.item_scores)
            ? j.item_scores.slice(0, rubricLen).map((v) => (Number(v) === 1 ? 1 : 0))
            : [Number(j.score ?? 0) === 1 ? 1 : 0];
          const contradiction = Number(j.contradiction ?? 0) === 1 ? 1 : 0;
          const rScore = itemScores.length ? itemScores.reduce((a, b) => a + b, 0) / rubricLen : 0;
          const strictPass =
            itemScores.length === rubricLen &&
            itemScores.every((v) => v === 1) &&
            contradiction === 0
              ? 1
              : 0;
          pr.model_answer = answers[pr.case_id] ?? '';
          pr.item_scores = itemScores;
          pr.contradiction = contradiction;
          pr.rubric_score = Number(rScore.toFixed(4));
          pr.qa_score = strictPass;
          pr.judge_reason = j.reason ?? '';
          passCnt += strictPass;
          rubricSum += rScore;
        }
        qaAcc = Number((passCnt / Math.max(1, probeResults.length)).toFixed(4));
        meanRubric = Number((rubricSum / Math.max(1, probeResults.length)).toFixed(4));
      }

      const recallRate =
        probeResults.filter((x) => x.recall_hit_expected).length / Math.max(1, probeResults.length);
      resultsByCheckpoint[String(cp)] = {
        checkpoint: cp,
        active_memories: activeMemories,
        bloat_ratio: Number((activeMemories / 18).toFixed(2)),
        recall_hit_rate: Number(recallRate.toFixed(4)),
        rubric_score: meanRubric,
        qa_accuracy: qaAcc,
        retrieval_p50_ms: percentile(latencies, 0.5),
        retrieval_p95_ms: percentile(latencies, 0.95),
        mean_injected_chars: Number(
          (probeResults.reduce((a, b) => a + b.injected_chars, 0) / probeResults.length).toFixed(1),
        ),
        llm_usage: env ? { ...env.usage } : { calls: 0, inputTokens: 0, outputTokens: 0 },
        probes: probeResults,
      };
      console.log(
        `  [N=${cp}] active_mem=${activeMemories} (bloat=${resultsByCheckpoint[String(cp)].bloat_ratio}x) recall_hit=${(recallRate * 100).toFixed(1)}% rubric=${meanRubric === null ? 'N/A' : (meanRubric * 100).toFixed(1) + '%'} strict=${qaAcc === null ? 'N/A' : (qaAcc * 100).toFixed(1) + '%'} p50=${resultsByCheckpoint[String(cp)].retrieval_p50_ms}ms p95=${resultsByCheckpoint[String(cp)].retrieval_p95_ms}ms`,
      );
    }
  } finally {
    if (env) await env.close();
  }
  return resultsByCheckpoint;
}

async function main() {
  const options = parseArgs();
  const tierDir = join(options.dataDir, options.tier);
  const stream = readJsonl(join(tierDir, 'stream.jsonl'));
  const probes = readJsonl(join(tierDir, 'probes.jsonl'));
  const manifest = JSON.parse(readFileSync(join(tierDir, 'manifest.json'), 'utf8'));
  const checkpoints = Object.keys(manifest.checkpoints)
    .map(Number)
    .sort((a, b) => a - b);

  mkdirSync(options.outDir, { recursive: true });
  const outPath = join(options.outDir, `${options.tier}_results.json`);
  const out =
    options.mergeExisting && existsSync(outPath)
      ? JSON.parse(readFileSync(outPath, 'utf8'))
      : { tier: options.tier, generated_at: new Date().toISOString(), arms: {} };
  for (const arm of options.arms) {
    out.arms[arm] = await runArm(options.tier, arm, stream, probes, checkpoints, options);
    writeFileSync(outPath, JSON.stringify(out, null, 2));
  }
  console.log(`\nSaved results -> ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
