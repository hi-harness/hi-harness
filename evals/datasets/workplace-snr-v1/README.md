# Workplace Event-Stream Noise-Scaling Benchmark (`workplace-snr-v1`)

A synthetic, strictly nested 180-day workplace event-stream benchmark designed to evaluate long-term agent memory under increasing signal-to-noise degradation (`30 ⊂ 200 ⊂ 1,000` turns).

## Dataset Structure

All three tiers share the exact same 18 evaluation questions (66 atomic rubric points) and 30 core turns spanning 180 simulated days, using synthetic project, service, and team names:

- `tier_30/`: 30 core turns (`100%` signal, 0 distractors).
- `tier_200/`: Exact superset of `tier_30` + 170 same-domain workplace distractors (`15%` signal).
- `tier_1000/`: Exact superset of `tier_200` + 800 disjoint low-relevance noise turns (`3%` signal, `seed = 20261225`).

## Evaluation Protocol

- **Judge**: Fixed full-stream judge that receives both per-question `reference_source_turns` and `all_core_stream_turns` (preventing false-positive contradiction penalties when an answer cites true background facts from other turns in the same stream).
- **Metrics**:
  - **Strict Pass Rate**: Percentage of questions where every atomic rubric point is satisfied AND `contradiction == 0`.
  - **Rubric Coverage**: Mean fraction of atomic rubric points satisfied.
- **Repeats**: 5 independent Reader + Judge trials per configuration (`18 questions × 5 trials = 90 probes` per cell), reported as `mean ± sample std`.

## Results Summary (`results.json`)

### 1. Strictly Nested 180-Day Noise Scaling (5 Repeats, Fixed Full-Stream Judge)

| Tier (`30 ⊂ 200 ⊂ 1,000`)              |      hi-harness (PR #647)       |     Mem0 (Top-5)     | Linger (Native Top-5) |
| :------------------------------------- | :-----------------------------: | :------------------: | :-------------------: |
| `tier_30` (0 distractors)              | **85.6% ± 5.0%** (rubric 94.7%) | 67.8% ± 4.7% (89.9%) | 75.6% ± 5.0% (91.5%)  |
| `tier_200` (+170 work distractors)     | **76.7% ± 7.2%** (rubric 91.2%) | 65.6% ± 2.5% (79.8%) | 51.1% ± 4.7% (91.0%)  |
| `tier_1000` (+800 low-relevance noise) | **68.9% ± 3.0%** (rubric 89.9%) | 57.8% ± 3.0% (86.2%) | 27.8% ± 3.9% (75.6%)  |

- At `tier_1000`, `hi-harness` maintained **341 active memories** vs. **6,233** for Mem0 (`1/18.3`).
- Relevance-filter ablation on `tier_1000`: enabling relevance filtering kept strict pass rate flat (`68.9% ± 3.0%` vs. `68.9% ± 5.0%`, rubric `89.9%` vs. `90.1%`) while reducing injected characters by **79%** (`817 → 171` chars/query), at the cost of median recall latency (`56 ms → 6.7 s`).

### 2. LongMemEval-S 60-Question Stratified Ablation (Official `gpt-4o-2024-08-06` Grader)

| Configuration                                                    |        Accuracy        | Mean Input Tokens | Mean Tool Calls | Repeats |
| :--------------------------------------------------------------- | :--------------------: | :---------------: | :-------------: | :-----: |
| Full-Context Reference                                           |     100.0% (60/60)     |      103,875      |      0.00       |    1    |
| hi-harness: Memory + Graph (No Filter)                           | 85.3% ± 1.4% (51.2/60) |       3,052       |      0.83       |    5    |
| hi-harness: Memory Generation + Hybrid (Graph OFF, No Filter)    | 85.3% ± 3.4% (51.2/60) |       3,052       |      0.80       |    5    |
| hi-harness: Product Default (Filter ON, Graph OFF)               |     81.7% (49/60)      |        639        |      0.95       |    1    |
| hi-harness: Calibrated Raw Hybrid Only (No Memory Gen, No Graph) | 80.3% ± 1.4% (48.2/60) |       3,015       |      2.23       |    5    |
| Mem0 (Top-5 / Top-10)                                            |     76.7% / 81.7%      |         —         |        —        |    1    |
| BM25 Keyword Baseline                                            |     58.3% (35/60)      |       2,540       |      0.00       |    1    |
| No-Memory Lower Bound                                            |     16.7% (10/60)      |         0         |      0.00       |    1    |

**Caveats**:

- The 60-question LongMemEval-S subset was used during prompt/retrieval tuning (not a held-out test set) and oversamples abstention questions (`15%` vs. `6%` in the full 500-question set).
- Enabling the knowledge graph produced identical mean accuracy (`85.3%` vs. `85.3%`) and zero net gain on `multi-session` questions (`48.3%` vs. `48.3%`); the lower sample standard deviation (`1.4%` vs. `3.4%`) is not statistically significant at `n = 5` (two-sided F-test `p = 0.11`).
