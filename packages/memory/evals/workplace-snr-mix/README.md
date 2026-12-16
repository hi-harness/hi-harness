# Workplace SNR-Mix Memory Evaluation

This evaluation measures `@hi-harness/memory` end-to-end across three signal-to-noise (SNR) tiers of a synthetic, privacy-audited multi-channel workplace stream (chat, IM groups, calendar updates, meeting notes, CI/PR notifications, tickets, and errors).

## Dataset Design

All three tiers share the **exact same 18 core cases (30 core turns)** distributed across a 180-day window (`2026-06-15` to `2026-12-11`), covering:

- Multi-turn fact merging and constraint updates
- Implicit invalidation and stale-premise interception
- Speaker and group provenance isolation
- Long-term user preference evolution

Background volume and composition vary across tiers:

| Tier        | Total Turns | Core Turns | Background Turns | Signal Ratio | Background Composition                                                              |
| ----------- | ----------: | ---------: | ---------------: | -----------: | ----------------------------------------------------------------------------------- |
| `tier_30`   |          30 |         30 |                0 |       100.0% | Clean signal baseline                                                               |
| `tier_200`  |         200 |         30 |              170 |        15.0% | 170 work-like distractor discussions and events                                     |
| `tier_1000` |       1,000 |         30 |              970 |         3.0% | 89 work-like distractors + 881 synthetic workplace noise turns (IM/CI/tickets/cron) |

All 18 probes are evaluated at the end of each stream against ground-truth-grounded atomic rubric items (3–4 verifiable criteria per case).

## Evaluation Arms

- `no_memory`: Lower bound — no memory retrieved.
- `L0_append`: Raw-append hybrid RAG baseline — stores every turn verbatim with `[timestamp] [channel / role / group / speaker]` metadata, no LLM extraction or decay.
- `L3_no_decay`: `@hi-harness/memory` extraction, consolidation, and hybrid recall with `disableAgeWeight: true`.
- `L4_full`: `@hi-harness/memory` full pipeline with bounded recency decay (`14`-day grace, `30`-day half-life, `[0.85, 1.0]`).
- `oracle`: Upper bound — feeds each probe's exact ground-truth core turns directly to the reader.

## How to Run

Build the workspace first (`pnpm build`), then run any tier:

```bash
node packages/memory/evals/workplace-snr-mix/run.mjs \
  --tier tier_30 \
  --arms no_memory,L0_append,L3_no_decay,L4_full,oracle \
  --batch-size 10
```

For `tier_200` and `tier_1000`, use `--batch-size 25`. To enable local ONNX embeddings, pass `--embedding-root <path>` or set `HH_MEMORY_EMBEDDING_ROOT`.

## Reference Results (`results/summary.json`)

Observed with bounded recency decay (`[0.85, 1.0]`), hybrid FTS + local ONNX embeddings, and `codex-cli` generation/reader/judge:

| Tier        | Arm           | Active Memories (Bloat) | Top-5 Recall | Rubric Coverage | All-Criteria Pass | Retrieval p50 / p95 |
| ----------- | ------------- | ----------------------: | -----------: | --------------: | ----------------: | ------------------: |
| `tier_30`   | `no_memory`   |               0 (0.00x) |         0.0% |            8.3% |              0.0% |                   - |
| `tier_30`   | `L0_append`   |              30 (1.67x) |       100.0% |           85.6% |             61.1% |     6.70 / 28.32 ms |
| `tier_30`   | `L3_no_decay` |              21 (1.17x) |        88.9% |           88.0% |             72.2% |     7.51 / 10.87 ms |
| `tier_30`   | `L4_full`     |              21 (1.17x) |        94.4% |           94.9% |             83.3% |     6.56 / 30.97 ms |
| `tier_30`   | `oracle`      |                       - |       100.0% |           93.5% |             83.3% |                   - |
| `tier_200`  | `no_memory`   |               0 (0.00x) |         0.0% |            6.9% |              0.0% |                   - |
| `tier_200`  | `L0_append`   |            200 (11.11x) |       100.0% |           90.7% |             77.8% |    36.31 / 65.34 ms |
| `tier_200`  | `L3_no_decay` |             125 (6.94x) |        94.4% |           93.5% |             77.8% |    17.45 / 23.98 ms |
| `tier_200`  | `L4_full`     |             111 (6.17x) |        94.4% |           93.5% |             77.8% |    16.65 / 23.35 ms |
| `tier_200`  | `oracle`      |                       - |       100.0% |           98.1% |             94.4% |                   - |
| `tier_1000` | `no_memory`   |               0 (0.00x) |         0.0% |           11.1% |              0.0% |                   - |
| `tier_1000` | `L0_append`   |          1,000 (55.56x) |       100.0% |           94.4% |             77.8% |  264.91 / 351.61 ms |
| `tier_1000` | `L3_no_decay` |             159 (8.83x) |        94.4% |           90.7% |             77.8% |    28.73 / 57.75 ms |
| `tier_1000` | `L4_full`     |             140 (7.78x) |        94.4% |           87.5% |             66.7% |    23.35 / 30.61 ms |
| `tier_1000` | `oracle`      |                       - |       100.0% |           98.1% |             94.4% |                   - |
