# Product memory ablation on 20 paired questions

[Results and per-question changes](RESULTS.md) · [Frozen measurements](observations.jsonl) · [Question IDs](ids.json)

## Completed Luna assessments

[Completed decisions and paired results](ALIGNED.md) · [Per-question observations](aligned.jsonl)

With every assessment completed, A/B/C/D/E scored **14/15/15/14/15 out of 20**, respectively. All five injected every labeled session on 17 questions. C and E each answered one of the three multi-session questions correctly. The other arms answered none. Adding notes to C did not change a single verdict. B matched E at a much lower construction cost, with one gain and one loss between them.

**Only one of the 21 arm-question pairs affected by fallback changed correctness under joint grading.** On `46a3abf7`, C counted three tanks instead of two after assessment. The original reader mentioned all three but excluded the older tank. This change does not establish that graph expansion found missing evidence.

**Judge sensitivity matters at this scale.** The original B and C answers to the evening preference question `195a1a1b` moved from incorrect to correct under joint grading despite identical reader outputs. Keeping their original grades would leave A/B/C/D/E at 14/14/14/14/15. Compare the two policies within the same grading pass. No default timeout change is recommended on this sample.

To isolate the effect of fallback, freeze the ordered inputs before foreground assessment. Match all 100 hashes against the original run. Retain 42 successful decisions and call the same tool-free Luna model for the 15 distinct inputs that previously fell back. The evaluation captures the product compiler's candidate payload, discards the capture pass, waits for the normal assessor outside the five-second timer and feeds its decisions to the compiler only if the payload still matches. The native 120-second request guard remains. A missing decision fails the comparison. Product defaults are unchanged.

For each question, pool both policies' distinct answers in hash order for a single blinded judgment. Reuse cached answers for identical injections. The completed comparison includes 20 questions per arm, even when no notes were generated. Fresh requests can vary in duration and output. Delayed results cannot reveal what a cancelled request would have returned.

## Original five-second run

**Keep raw hybrid search as the baseline.** A answered 14/20 correctly with no model calls for ingestion. B covered one additional complete set of sources but traded one correct answer for another. C changed 17 ordered recall inputs and lost one answer net. Graphing notes in D changed nine inputs relative to B without changing any verdict.

E scored 15/20 at the highest build cost, 6.29 million input tokens. Against A it gained two answers and lost one. Both scored 9/13 when neither fell back. Against B, both wins coincided with a difference in fallback status. These small, selected comparisons do not establish a reliable graph advantage. D used about one tenth of E's build input with a one-answer gap.

**The dominant measured query cost was relevance assessment.** Warm search medians ranged from 8 to 13 ms. Median search plus injection took 4.62–4.84 seconds. Of 57 unique assessment requests, 15 fell back at about five seconds. A fresh connection per request contributed setup time. This warrants checking persistent-host behavior before drawing a product latency conclusion.

## What varies

Every arm searches the same complete sessions with product hybrid retrieval. A graph contributes evidence to the product fusion and packing step. It does not append all related facts to the prompt.

| Arm | Documents available to search | Graph input | Comparison                                                   |
| --- | ----------------------------- | ----------- | ------------------------------------------------------------ |
| A   | Raw                           | Off         | Local search baseline                                        |
| B   | Raw and notes                 | Off         | B versus A tests generating and searching notes              |
| C   | Raw                           | Raw         | C versus A tests the graph alone                             |
| D   | Raw and notes                 | Notes       | D versus B tests the incremental value of graphing notes     |
| E   | Raw and notes                 | Raw         | E versus B tests the same raw graph as C, with notes present |

E versus C isolates adding notes with the raw graph held fixed. E versus D switches graph source. A versus E measures the joint change. This experiment does not isolate the contributions of individual graph algorithms.

Product code is pinned to [6c46a55e](https://github.com/hi-harness/hi-harness/commit/6c46a55e). No pending graph PRs are layered on top. The [earlier exploratory run](https://github.com/hi-harness/hi-harness/tree/c359905b/packages/memory/evals/longmemeval-s/ablation) used another extractor, ranker and corpus. Its numbers cannot establish product lift.

## Why coverage and correctness diverged

- In `a40e080f`, A and C both ranked the labeled session first. A injected two excerpts from it and contained both requested company names. C injected one excerpt containing only one name. A was graded correct and C incorrect. Neither used fallback. A session-level hit can still omit the answer.
- In `9d25d4e0`, the source ranks were `[0,4,1]` in A and `[4,0,1]` in C. The graph changed which of three sessions was missing. Separately, one malformed JSON response in D failed both note indexing jobs. The notes remained searchable.
- In `46a3abf7`, E correctly counted three tanks despite only two of three source IDs surviving. A and B both fell back, E did not. The grader accepted the count. That verdict alone does not show which evidence was necessary.
- In `ba358f49`, A and C retrieved both target sessions. A retained one after assessment. C hit the five-second timeout and retained both through fallback. That extra coverage cannot be attributed to graph ranking alone.

## Sampling and controls

The prior [60-question probe](probe60.json) had 22 historical stores with facts. The frozen subset keeps all three multi-session and five preference cases, plus six of seven each for user and assistant single-session questions, ordered within strata by SHA-256 of `hh20:` plus ID. This selection favors cases that previously produced graphs. It excludes temporal reasoning, knowledge updates and abstentions.

Keep every labeled source and the two shortest remaining sessions by role-prefixed JavaScript string length, breaking ties by original index. Keep original session and turn order. Pass neutral session identifiers and original dates, with no answer labels or question supplied to generation. Labels therefore affect corpus selection and scoring. This deliberately easy, low-interference test cannot predict full-history accuracy. Keep every zero-note, empty-graph and failed job in the denominator.

- **Write path.** Use one fresh SQLite scope per question and snapshot. Store role-prefixed sessions as text with the benchmark source kind `lme_session`. The app normally excludes documents marked `original` from foreground search. Exposing raw sessions is an explicit benchmark choice. Generate once per question with the generation service, its LLM model and projection. Reuse the resulting active documents. Use the same product graph extractor and queue for either source, with two hops at search. Wait for indexing jobs to drain. This is a snapshot at queue drain. Closing the service can interrupt automatic entity resolution or causal maintenance. No separate sweep is requested.
- **Isolation.** A and C share a database. B and D share a second database. Clone C for E and add the same notes without graphing them. Require B to give the same ordered non-graph payload on E's database. Compare stored chunk content, spans, embedding profiles and vectors across copies, ignoring random chunk IDs. Verify matching C/E graph rows, including fact vectors, entity links and causal links. A separate graph-free build measures local indexing time. It does not serve queries.
- **Read path.** Use multilingual E5-small q8, 384 dimensions, and the product keyword and temporal channels. Mirror an empty foreground chat with the question date, hybrid mode, top five, 4,000 characters and store rerank off. Apply the product conversation filter against the original generation state for a new chat and assert that there is no resident profile. Pass results to the runtime's `compileMemoryInjection` and `createChatMemoryAssessor` with local RRF fallback and the product timeout. Profile discovery is pinned to a single Codex Luna profile. Model calls use real tool-free native inference with gpt-6-luna through a fresh isolated connection. This exercises the product components outside a running desktop or persistent host. Fresh connections can increase timeout rates.
- **Scoring.** Track whether every target conversation ID appears before and after injection. A projected note counts for the conversation ID on its source. Even a partial excerpt can count, so this measures provenance, not answer sufficiency. The evaluation reader sees the actual injection, question and date, with no further retrieval. The same model grades distinct answers together in hash order against the reference, blind to arm. This is a single model judgment, with shared model bias and no official or human grade.
- **Cost.** Measure one warm-up and the median of three timed local searches per arm, checking repeatability. Time injection separately, including model startup. Reuse identical assessment inputs within a question and identical reader prompts across arms. Charge each arm the original request for standalone comparisons and count unique requests once for the overall totals. Construction model counts come from saved completions, including malformed responses. Timings are summed service durations under local load. Cached input is part of input. Missing timeout usage cannot be priced as zero. No invoice, dollar estimate or production latency forecast is implied.

## Reproduction

From this directory, run `node summarize.mjs --check` and `node aligned-results.mjs --check` on Node 22 to verify pairing and regenerate the tables in memory offline. Each JSONL row holds session indices, a corpus digest, graph and build counts, and per-arm ranks (one-based, zero if absent), request digests, timing, usage, blinded answer position and verdict. The private caches are needed to regrade or inspect source text.

For a live run, start at the checkout root with the [cleaned LongMemEval-S dataset](https://github.com/xiaowu0162/LongMemEval), local Xenova multilingual-e5-small q8 files and an authenticated CLI with Luna access. These commands send benchmark content to the model and consume quota. Use a new private output directory for each run. Keep databases, excerpts, model responses and logs out of Git. Model output, random tie breaks, hardware and timeouts can vary.

```sh
pnpm install --frozen-lockfile
pnpm exec tsc -b packages/memory apps/runtime-service plugins/storage/sqlite
export EVAL=packages/memory/evals/longmemeval-s/ablation
export OUT="$(mktemp -d)"
export DATA=/path/to/longmemeval_s_cleaned.json
export MODEL_DIR=/path/to/multilingual-e5-small
node "$EVAL/subset.mjs"
export DATA="$OUT/probe60_data.json"
node "$EVAL/generate.mjs"
WORKERS=3 node "$EVAL/build.mjs"
WORKERS=1 node "$EVAL/build.mjs" --generated
WORKERS=1 node "$EVAL/build.mjs" --base
node "$EVAL/recall.mjs"
node "$EVAL/answer.mjs"
node "$EVAL/pack.mjs"
node "$EVAL/summarize.mjs"
node "$EVAL/summarize.mjs" --check
node "$EVAL/aligned.mjs"
node "$EVAL/answer.mjs" --aligned
node "$EVAL/aligned-results.mjs" --pack
node "$EVAL/aligned-results.mjs" --check
```

Independent build stages overlapped in the recorded run. Finish all builds before serial recall. The packing and reporting commands replace the tracked measurements and results. `REPLAY_ONLY=1` rejects cache misses for model requests. Never reuse a partially built store after changing inputs or code.
