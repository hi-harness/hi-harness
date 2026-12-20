# MemoryAgentBench FactConsolidation 10-Question Probe & Pre-Recall Ablation

Evaluates `@hh/memory` write-time conflict resolution and read-time convergence on a stratified 10-question probe from [MemoryAgentBench](https://github.com/HUST-AI-HYZ/MemoryAgentBench) `Conflict_Resolution` (`FactConsolidation-SH / MH`, `6K / 32K`).

## Files

- `select_probe10.py` — Extracts and verifies the frozen 10-question probe manifest (`probe10.json`), resolving exact `gold_chains` (fact IDs and 4096-token chunk indices) for every hop.
- `probe10.json` — Frozen 10-question probe (5 from 6K, 5 from 32K; 6 SH + 4 MH).
- `mab_bridge.mjs` — Node stdio NDJSON bridge (`@@HH_MEM@@`) wrapping `@hh/memory` (`createMemoryService`, `createEmbeddingProvider` with local `towing/gte-small-zh`, `createMemoryGenerationProjection`, and `@hh/memory/generation`) with `C4a / C4b / C4c` telemetry.
- `hh_memory_bridge.py` — Python stdio client for `mab_bridge.mjs`.
- `run_probe10.py` — End-to-end probe runner computing `C4a` (detection), `C4b` (adjudication/deletion), `C4c` (recall convergence), official `substring_exact_match`, token usage, and latency across `keyword` vs `hybrid` pre-recall arms.
- `mab_bridge.test.mjs` — Offline unit & integration tests (mock LLM + real SQLite + local `towing/gte-small-zh` ONNX embedding).

## Offline Verification ($0 API Cost)

```sh
pnpm --filter @hh/memory build
node --test packages/memory/evals/mab-factconsolidation/mab_bridge.test.mjs
/Users/jiangshuo/.gemini/antigravity/brain/e5fffd69-fb7f-4142-afc2-2d4e2a533999/scratch/.venv/bin/python \
  packages/memory/evals/mab-factconsolidation/run_probe10.py --llm-mode mock --mode both
```

## Paid Model Run (Requires Explicit Confirmation + API Key)

```sh
MAB_LLM_API_KEY=... MAB_LLM_MODEL=gpt-4o-mini MAB_READER_MODEL=gpt-4o-mini \
/Users/jiangshuo/.gemini/antigravity/brain/e5fffd69-fb7f-4142-afc2-2d4e2a533999/scratch/.venv/bin/python \
  packages/memory/evals/mab-factconsolidation/run_probe10.py --llm-mode openai-compatible --mode both
```
