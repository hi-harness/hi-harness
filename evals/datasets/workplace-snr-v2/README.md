# Workplace memory under increasing distraction

[Results and costs](results/report.md) · [Ranked source IDs and timings](results/retrieval.jsonl) · [Model transcripts](results/answers.jsonl)

What gets lost when the same question is asked over a larger history? This diagnostic isolates raw retrieval. The previous [v1](../workplace-snr-v1/README.md) ranking is withdrawn. The [historical prompt audit](../workplace-snr-v1/prompt-audit.md) confirms shared reader and judge instructions. The old length shortcut and overlap with an organizer example remain limitations.

## What changed

Twenty seeded fictional users each have a separate 180-day timeline, 16 answerable questions and two missing-information controls. We generate new projects, assignments, quantities, preferences, timestamps, event IDs and question order. Each user gets the same questions across components and tiers. Filtering a larger stream to the prior IDs reproduces the prior stream byte for byte after canonical serialization.

| Events | Target facts | Workplace distractors | Unrelated activities |
| -----: | -----------: | --------------------: | -------------------: |
|     30 |           30 |                     0 |                    0 |
|    200 |           30 |                   170 |                    0 |
|  1,000 |           30 |                   235 |                  735 |

The last step adds 65 workplace events and 735 club events. Target events provide the annotated history for the questions, including superseded facts. Workplace distractors concern other projects or other topics within a project. Club events reuse workplace sentence patterns. Sampling matches the target length histogram every 30 distractors. Each full stream has identical length support across classes and total variation below 0.06. The generator checks nesting, counts and evidence links. Only timestamps and text are indexed. Labels and references are kept separately.

There are 360 user-question pairs drawn from **18 shared task templates**. Repeated templates and nested tiers are correlated. The two refusal questions also have distinctive wording. Project labels are strong cues and length can still identify a sentence pattern. Treat these as controlled probes. They say little about new task families, real users, implicit personalization or learning from chat.

## Reading the results

We ran 180 fresh builds and 3,240 searches. Coverage requires all designated sources among at most five hits. Missing-information controls contribute latency only. For HH at 1,000 events, all 40 incomplete sets come from just two templates. The latest budget appeared in 0/20 searches and the user's own responsibility in 2/20. This is sensitive to wording. The same budget query asks how much can be spent without repeating the phrase “expense limit.”

The reader pilot uses only three fixed cases at 1,000 events. The controls receive either no evidence or all designated sources in time order. Each query gets a separate reader call with local citation numbers, then a separate judge call without the arm name. Both use gpt-6-luna through the repository's Codex inference helper. [Shared prompts](prompts.json) have no worked examples. The logs contain the exact application prompts, outputs and reported usage. The harness adds its own context. The same model judges its own family of answers and has no independent human calibration here.

User 0's budget changed from 50 to 77. HH surfaced the old amount and the reader answered 50. With the designated sources the reader answered 77 and cited only the update. This explains why full source coverage, citation equality and answer accuracy differ. For user 1 the Mem0 reader received both shipments and still abstained. The wording of the supplementary shipment may be ambiguous. These cases check the pipeline and cannot establish a winner.

## Recompute without a model

Run in this directory using Python 3.12 with assertions enabled.

```sh
python3 audit.py
python3 -m unittest
python3 inspect_run.py --engine hh --user 0 --tier 1000 --task 0
python3 inspect_run.py > /tmp/workplace-expanded.jsonl
```

The audit regenerates every input, checks SHA-256 against each build, rejects duplicate or missing cells, validates per-tier hits, reconstructs both prompts, parses raw responses and compares the regenerated report. Each retrieval row contains one build and 18 searches in question order. The expander resolves the IDs to complete source texts. The QA field q indexes shuffled questions, while task is the fixed zero-based template index. Replaying a recorded verdict checks accounting, not the judgment's truth.

## Re-run the components

Measured on macOS using Node 22.19.0 and Python 3.12.13. HH uses this checkout's packages at main ae9fc10f95e5e91fbb9167db93354181886ec3fc. Use the locked dependencies and a fresh output directory. Provide the local GTE files listed in [the manifest](memory-model.json) under GTE, including the quantized model in onnx/. The script below assumes Bash and starts at the repository root.

```bash
set -eu
pnpm install --frozen-lockfile
pnpm exec tsc -b packages/memory apps/runtime-service plugins/storage/sqlite
node scripts/build/copy-assets.mjs
cd evals/datasets/workplace-snr-v2
export OUT="$(mktemp -d)"
export LINGER="$OUT/linger"
export GTE="${GTE:?Set GTE to the local model directory}"
git clone https://github.com/simplexai-labs/linger.git "$LINGER"
git -C "$LINGER" checkout d4dd925502d4540788a31a8f43ac97996a3c29c7
uv venv --python 3.12.13 "$OUT/venv"
source "$OUT/venv/bin/activate"
uv pip sync requirements.txt
python - <<'PY'
import hashlib, json, os, pathlib
for name, digest in json.load(open('memory-model.json'))['files'].items():
    assert hashlib.sha256((pathlib.Path(os.environ['GTE']) / name).read_bytes()).hexdigest() == digest
PY
python corpus.py "$OUT"
node retrieve.mjs hh "$OUT" {0..19}
node --experimental-strip-types retrieve.mjs linger "$OUT" {0..19}
mkdir "$OUT/home"
HOME="$OUT/home" python mem0_run.py "$OUT" {0..19}
```

- HH uses SQLite, local GTE and hybrid recall. Indexing waits for the queue to drain. Graph and reranking are off.
- Mem0 2.2.1 uses add with infer=False, local Qdrant, the same GTE weights via ONNX CLS pooling and search with reranking off. No optional FastEmbed BM25 or spaCy language model was installed.
- Linger uses its pinned in-memory BM25 module. Scoring happens during search. The build includes checking the revision and preparing documents. There is no database or wiki ingestion.

These are different component paths with no generation or LLM calls during ingestion or retrieval. Build and search milliseconds are per cell and per query. Workers shared a host. HH initializes its provider per build while Mem0 shares its encoder across builds. Timings describe this run only. Mem0 also records encoder tokens. No currency rate or machine cost is assumed.

## Optional reader and judge

With an authenticated Codex runtime and model access, continue in the same shell. Model calls consume quota. The included pilot selected users 0, 1 and 2 with tasks 0, 4 and 17 respectively. Two failed reader calls were retried once by resuming the pilot. Their original attempts remain under previousReader with unknown token cost. Invalid responses stay unknown.

```bash
node qa.mjs "$OUT" pilot
python audit.py --pack "$OUT" --dest "$OUT/pilot"
python audit.py --dest "$OUT/pilot"
```

For a full run use all in place of pilot with an optional repeat count from 1 to 5. Pass --scope all and --repeats with the same count to both audit commands. One round schedules 5,400 reader calls and up to 5,400 judge calls. Repeats measure variability on fixed inputs. Only the pilot was run. Use a fresh directory after changing code, corpus, model or configuration.
