# Reproduce the 30-event pilot

## Verify the published scores offline

Use Python 3.12 from `evals/datasets/workplace-snr-v1/validation` in a checkout of this commit. The Python standard library is sufficient.

```sh
python3 -m unittest test_audit
python3 ../replay_history.py
python3 audit.py 30
```

[Retrieval](results/30/retrieval.jsonl) stores one record per system with 18 ordered contexts. [Answers](results/30/answers.jsonl) stores one reader response and one judge response per system, question and round. [Calls](results/30/calls.jsonl) records each attempted model invocation, including retries. The [summary](results/30/summary.json) contains the file digests, per-round and per-question totals, usage and latency distributions. All question numbers in the files are one-based. The Python functions use zero-based positions.

To inspect both exact application messages for the first round of the spending-limit question, run the following from the same directory.

```sh
python3 - <<'PY'
from audit import ROOT, read_lines
from evaluate import decode, judge_input, reader_input

d = ROOT / "results/30"
pairs = {r["cell"]: r for r in read_lines(d / "answers.jsonl")}
for snapshot in read_lines(d / "retrieval.jsonl"):
    engine = snapshot["engine"]
    row = pairs[f"{engine}-30/q06-r1"]
    print(engine, reader_input(5, snapshot["recall"][5]["context"]))
    answer = decode("reader", 5, row["reader"]["raw"])["answer"]
    print(judge_input(5, answer))
    print(row["judge"]["raw"])
PY
```

## Fixed conditions

- [Messages](stream-30.jsonl) carry only an opaque ID, time and text. The adapters ingest the same messages in chronological order as user turns. There are 18 [questions](questions.json) and 20 [atomic checks](grading.json). Source IDs, expected answers and rubrics stay outside indexing and answering.
- Each system builds once and searches once per question. For each round we rotate the system order by question, with up to four concurrent jobs. The [reader and judge prefixes](../prompt-audit.md) match the historical experiment byte for byte. The reader sees the question and the selected context. The judge sees the question, ordered rubric, source messages, all 30 core turns and the answer. It receives no system name, rank or retrieved passages.
- [Model calls](inference.py) use Codex CLI 0.177.4, ephemeral sessions, medium effort, tool-free responses and no web search. `gpt-6-luna` handles memory generation, graph extraction, relevance and answers. Only grading uses `gpt-6.3-astra`. Inputs are serialized with `ensure_ascii=False` and two-space indentation for the common prompts. No temperature override is sent to Codex.
- Both embedding adapters use the same [pinned](memory-model.json) q8 `towing/gte-small-zh` ONNX weights, tokenizer, 512 dimensions, normalized CLS pooling, empty prefixes and hi-harness provider. The [bridge](mem0.mjs) retains the historical overlap-and-average operation for Mem0 batch inputs longer than 420 characters. Individual memories and questions fit in one pass. Linger uses its native PostgreSQL search.
- [hi-harness](hh.mjs) uses the memory implementation in this checkout. Three ten-message batches in one conversation invoke [organizer 1.25](../../../../packages/prompts/templates/memory/organize.v1.25.md), pre-recall limit 12 and the profile projection. This run had no resident profile entries. A fresh store inherits [graph enabled and maxHops 2](../../../../packages/memory/src/config.ts). It indexes the generated memories and awaits the [product extractor](../../../../packages/memory/src/graph-extraction.ts) after each batch. Hybrid search uses keyword, vector and stored graph candidates, a 4,000-character base budget and up to five items after profile deduplication. The original experiment's [relevance prompt](../../../../packages/prompts/templates/memory/relevance-decision.v1.2.md) runs once outside the foreground timer. The [Runtime compiler](../../../../apps/runtime-service/src/bootstrap/memory/memory-context.ts) keeps scores at least 0.70 without a local fallback. A second store rerank is disabled.
- [Mem0 OSS 2.2.1](mem0_run.py) uses `Memory.add(infer=True)` in batches of ten, its own additive extraction prompt from `mem0.configs.prompts`, fresh on-disk Qdrant and `Memory.search(top_k=5)`. This version's local `MemoryConfig` exposes no graph switch. The pinned minimal installation lacks the optional spaCy and FastEmbed modules, so Mem0's optional NLP and BM25 paths were inactive.
- [Linger](linger.mjs) uses [d4dd9255](https://github.com/simplexai-labs/linger/tree/d4dd925502d4540788a31a8f43ac97996a3c29c7), [its fact prompt](https://github.com/simplexai-labs/linger/blob/d4dd925502d4540788a31a8f43ac97996a3c29c7/apps/node-services/prompts/memory/facts/fact-extraction.md), `MemoryChunkIndex`, `SessionFactIndex` with concurrency two and `queryPersonalKnowledge`. The original adapter selects up to three facts and two chunks, filling unused slots from remaining facts then chunks. [PostgreSQL](linger_db.py) is disposable and listens only on a private local socket. The exact Linger revision from the historical experiment could not be independently established.
- A strict pass needs every item scored 1 and contradiction 0. A malformed response triggers a retry of that stage only. An exhausted retry budget stops the run. Partial credit averages a question's item scores, then averages questions. The [audit](audit.py) preserves historical rounding and checks complete paired cells, prompt and output hashes, model IDs, usage and evidence selection. The [calls](results/30/calls.jsonl) include synthetic native outputs and request digests. Fresh runs also retain full native input text privately. The saved pilot's graph and extraction request counts were cross-checked by replaying the native adapters with recorded model outputs. Only the original measured snapshots and timings enter the table.

## Prepare a new run

Use a clean checkout of this commit, Node 22.19.0 and pnpm 10.32.1 for hi-harness. The pilot used macOS, PostgreSQL 17.12, Python 3.12.13, uv, npm, Git and Codex CLI 0.177.4. Put `initdb`, `pg_ctl`, `psql` and `codex` on PATH. Run as a non-root user. Model access to both named models is required for fresh calls. Authentication stays in the local CLI. The public evidence contains no login files.

From the repository root, in one shell, prepare a private scratch directory and the pinned dependencies.

```sh
set -eu
umask 077
pnpm install --frozen-lockfile
pnpm typecheck
node scripts/build/copy-assets.mjs
cd evals/datasets/workplace-snr-v1/validation
export WORK="$(mktemp -d)"
export RUN_DIR="$WORK/run"
export GTE="$WORK/gte-small-zh"
uv python install 3.12.13
export PYTHON="$(uv python find 3.12.13)"
uv venv --python "$PYTHON" "$WORK/mem0"
export MEM0_PYTHON="$WORK/mem0/bin/python"
uv pip install --python "$MEM0_PYTHON" -r requirements.txt
node prepare_model.mjs

export LINGER_ROOT="$WORK/linger"
git init -q "$LINGER_ROOT"
git -C "$LINGER_ROOT" fetch --depth=1 https://github.com/simplexai-labs/linger.git d4dd925502d4540788a31a8f43ac97996a3c29c7
git -C "$LINGER_ROOT" checkout --detach FETCH_HEAD
npm install --prefix "$WORK/tools" node@26.5.0
export NODE_LINGER="$WORK/tools/node_modules/.bin/node"
(
  cd "$LINGER_ROOT"
  export PATH="$(dirname "$NODE_LINGER"):$PATH"
  npx --yes pnpm@11.7.0 --filter './apps/node-services...' install --frozen-lockfile --ignore-scripts
)
```

You can now reproduce the Linger language-check diagnostic on the published model outputs without using a model, a server or PostgreSQL.

```sh
"$NODE_LINGER" --import "$LINGER_ROOT/apps/node-services/node_modules/tsx/dist/loader.mjs" \
  inspect_linger.mjs results/30/calls.jsonl
```

## Run exactly one tier

The next step makes paid or quota-consuming calls. A complete 30-event run needs 270 successful answers and 270 successful judgments, plus native memory calls. The published run had three independent builds with some overlap. The convenience script starts them sequentially. A fresh run can differ in model outputs, index ordering and latency. Use the offline path for an exact score replay.

```sh
./run.sh 30
"$PYTHON" audit.py 30 --results "$RUN_DIR/export"
```

A new run needs an empty directory outside the checkout. Keep the private `prompts` and `calls` directories together. Each native prompt file has the same basename as its call receipt. For an interrupted answer or judging phase, keep the three finished snapshots and run the following commands. Changed inputs are rejected. A build failure needs a fresh run directory.

```sh
"$PYTHON" evaluate.py 30
"$PYTHON" audit.py 30 --export "$RUN_DIR" --results "$RUN_DIR/export"
```

The scripts use the reference adapters in this directory. They exercise native memory components and a shared reader. They do not simulate a complete desktop user session. The Runtime context compiler is imported from this checkout, following the [existing memory evaluation](../../../../packages/memory/evals/longmemeval-s/ablation/aligned.mjs). Its path is an internal dependency.
