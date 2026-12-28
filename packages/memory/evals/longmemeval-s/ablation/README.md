# LongMemEval-S paired retrieval ablation

See [results](RESULTS.md) for all counts and costs, [frozen question IDs](ids.json) for the sample and [observations](observations.jsonl) for the per-question record. Run `node summarize.mjs --check` here to verify the published numbers offline. It only needs Node.js 22. The measurements are for a small conditional sample, with one model draw per distinct request.

## What changed the answer?

**Start with raw hybrid search for a low-cost baseline.** It answered 17 of 20 questions correctly without a generation model at ingest. Adding a compact graph built from raw text covered two more sets of reference sessions in the first five excerpts. One translated into a correct answer. Generated notes helped one question and hurt one. Adding both features helped two and hurt two.

| Storage choice                       | All sources at five | Answers correct | LLM input / output to build all stores | Mean rank input / output per query | Median recall |
| ------------------------------------ | ------------------- | --------------- | -------------------------------------- | ---------------------------------- | ------------- |
| R · raw                              | 17/20               | 17/20           | 0 / 0                                  | 18,159 / 11                        | 4.19 s        |
| M · raw + notes                      | 16/20               | 17/20           | 4,947,890 / 568,272                    | 19,129 / 13                        | 4.78 s        |
| G · raw + independent graph          | 19/20               | 18/20           | 3,858,719 / 73,824                     | 18,059 / 12                        | 4.38 s        |
| MG · raw + notes + independent graph | 17/20               | 17/20           | 8,806,609 / 642,096                    | 18,179 / 12                        | 4.48 s        |

Build counts reuse historical data for R and M. G and MG include one identical new graph each. R still pays local embedding and indexing costs. The independent graph costs about 193k input and 3.7k output tokens per store on average. How often those stores are queried determines the amortized cost. For a given model, multiply uncached input, cached input and output by their respective rates, then divide build cost by queries per store and add per-query cost. Provider billing records and historical model prices were unavailable.

**Keep the existing fusion as the routing baseline.** On the separate experiment using graphs over generated notes, C achieved 19/20, compared with 17/20 without graphs, 16/20 with a separate graph pool, and 18/20 with the same separate pool plus hints. C and MG have different graphs and routing policies. Their difference cannot be attributed to a single change.

Three examples illustrate why candidate coverage and answers are measured separately.

- In question `06f04340`, an excerpt about homegrown ingredients ranked 19th in the regular pool. It reached the fused pool at position 23 but missed the split pools entirely. Only C answered correctly among A–E. The character budget often bound before the count limit.
- In `ba358f49`, both independent graph arms supplied the second session needed to calculate an age. Both readers succeeded. Neither non-graph arm had that session after ranking.
- In `9d25d4e0`, G returned all three reference sessions for a counting question. All nine answers were judged wrong. Session coverage alone cannot guarantee sufficient evidence or correct reasoning.

This pilot is directional. A one-question change is five percentage points. The four storage arms include only three multi-session questions. Joint and split grading changed five of 180 verdicts. In particular B and M had byte-identical rank and reader prompts for every question but differed by one correct answer under separate grading. The main table uses a single joint grade per distinct answer per question. The [sensitivity table](RESULTS.md#judge-sensitivity) shows both outcomes. These results do not establish a general winner.

## Questions and controls

The historical 60-question probe had 22 stores with facts. Keep all three multi-session and five preference questions, and six of seven each for single-session user and assistant questions. Within stratum take the smallest SHA-256 values of `hh20:` plus question ID. The selection uses availability and type only. It excludes 38 empty graphs and has no time-reasoning, knowledge-update or abstention questions. The same 20 questions appear in both experiments.

Each question has an isolated SQLite store. The local embedding is multilingual-e5-small q8 (384 dimensions). Use the same query vector, disable age weighting and bound the reranker input at 40 candidates and 24,000 content characters per query. Metadata and JSON overhead are additional. Count all labeled sessions represented by the returned source IDs. A projected note can carry only its first source. This metric can undercount multi-source notes and overcount weak excerpts. Check reader accuracy separately.

### Routing experiment

All five arms can search both raw chunks and generated notes. A searches chunk vectors alone. B uses the standard non-graph hybrid (keyword and vector plus time when applicable). C uses standard hybrid with the stored graph over **generated notes**. All use the same graph seed ranking and expansion code where applicable. D and E give the stored graph its own admission step before the shared ranker.

D and E take up to ten graph paths within 6,000 characters, reserve 30 places and 18,000 characters for B, then backfill unused space from B and finally the graph. Duplicate source sets are removed by memory ID and excerpt content. A bundle and a single excerpt can overlap. Both arms debit hint length to keep identical pools. Only E shows the fact statements and link types. D versus E measures this hint package, including single-fact hints. It cannot isolate edge type alone. Budgets cap admissions and need not fill all 40 places.

### Construction experiment

| Arm | Searchable corpus                               | Graph                           |
| --- | ----------------------------------------------- | ------------------------------- |
| R   | Raw sessions, keyword and vector                | None                            |
| M   | R plus historical generated notes               | None                            |
| G   | Raw sessions, keyword and vector                | Independent raw graph           |
| MG  | Raw sessions plus the same generated notes as M | Same independent raw graph as G |

The legacy graph was built from generated notes. Reusing it in G would leak the memory generation step. Instead, graph.mjs reads only raw chunks and sends batches of up to 145,000 content characters without questions, gold IDs, answers or generated notes. Luna returns at most 30 facts per batch. Keep supported predicate labels, check the named entity occurs in the cited chunk, and attach that chunk as evidence. This is a compact experimental extractor. It does not verify each paraphrase, resolve identities like the production extractor, or annotate directed causal edges. It links normalized topic strings and uses HH semantic and temporal connections. G and MG share this graph, with one multi-chunk path moved up to slot three when available so long chunks do not exhaust the graph budget before expansion. They send original excerpts without hints and charge only excerpt characters. Compare these arms within this experiment. They do not estimate the impact of deploying the production extractor on raw data.

The arm4 and gen snapshots must contain identical raw documents and source IDs. The input check also compares raw chunk text and tests whether replacing answer/noans markers in historical FTS titles changes the first 150 lexical results. The reranker and reader get no session IDs, titles, gold annotations or model scores. Historical generation could have seen annotation-bearing source IDs. Regenerating anonymized notes is needed to rule out that residual confound.

## Reading, scoring and cost

The host's isolated native inference connection runs gpt-6-luna with no tools. A listwise evaluation prompt selects up to ten IDs after a stable hash shuffle. This is an experimental ranker, distinct from production binary filtering. Pack complete groups up to ten excerpts, three per document, 12,000 characters total. A separate reader receives the first five packed excerpts with dates. It cannot retrieve more text. The same model judges distinct answers in hash order, blinded to the arms, against the reference. The judge can make mistakes and shares a model family with the reader. No human or official benchmark grade is claimed. The first-five prefix can cut a group at the boundary.

Reported input includes cached input and the native harness overhead. Output includes reasoning where reported. Ranking cost excludes reading and grading. A cached identical request is attributed its original time and token counts in each arm for standalone comparisons. Distinct-key totals count it once. Build times combine historical ingestion and new graph model and embedding service times. They exclude orchestration and persistence overhead for the new graph. The historical raw and generated snapshots came from separate runs, with unknown cache conditions and no itemized invoice. Time and tokens are resource measures, not currency or a production latency forecast.

Each JSONL row contains one question. In each run, `ranks` contains one rank per labeled source (zero means absent), `pool` indicates full coverage before selection, and `correct` records the blinded judgement at `position`. The rank, read, grading and graph batch tuples are request digest, call count, input, cached input, output and elapsed ms. Build arrays are defined in [pack.mjs](pack.mjs). The offline summary recomputes aggregates, without rejudging answers.

## Live reproduction

Use a clean checkout with full Git history, pnpm dependencies, Node.js 22, the local E5 artifacts, and the CLI logged in with access to the specified model. Run from the repository root. Keep all working data outside the checkout. Live steps send benchmark content to the model and consume quota. Use a new private OUT directory for each change of inputs, model or code. Never publish caches, answers, source excerpts or databases.

```sh
pnpm install --frozen-lockfile
pnpm check
git fetch origin pull/952/head pull/953/head
export EVAL=packages/memory/evals/longmemeval-s/ablation
export OUT="$(mktemp -d)"
export DATA=/path/to/probe60_data.json
export RAW_STORES=/path/to/raw/stores
export STORES=/path/to/generated/stores
export MODEL_DIR=/path/to/multilingual-e5-small
node "$EVAL/check-inputs.mjs"
node "$EVAL/pool.mjs"
node "$EVAL/rank.mjs"
node "$EVAL/answer.mjs"
node "$EVAL/graph.mjs"
node "$EVAL/pool.mjs" --factor
node "$EVAL/rank.mjs" --factor
node "$EVAL/answer.mjs" --factor
node "$EVAL/answer.mjs" --joint
node "$EVAL/pack.mjs"
node "$EVAL/summarize.mjs"
```

The pinned candidate ranking revisions are in [prepare.mjs](prepare.mjs). It combines their trees locally in a disposable module directory. Neither branch is changed. Model responses are cached by prompt and model digest. Set `REPLAY_ONLY=1` to fail on a cache miss. Exact source snapshots and responses are external inputs. The frozen JSONL supports exact offline metric reproduction, while fresh model calls can produce different results.

The published run used historical local snapshots. To reconstruct the input probe with a fresh copy of the official cleaned dataset, set DATA to that full file and run the following from the repository root. These commands prepare new data outside the checkout and incur model usage. The historical eligibility audit can be skipped for a fresh sample with different graph availability.

```sh
node "$EVAL/subset.mjs"
export DATA="$OUT/probe60_data.json"
node "$EVAL/../run.mjs" --data "$DATA" --out "$OUT/fresh" --model-dir "$MODEL_DIR" \
  --embedding local --arms arm4_raw_hybrid,arm5_gen_nograph,arm6_gen_graph --repeats 0
export RAW_STORES="$OUT/fresh/stores"
export STORES="$RAW_STORES"
```

For more on building new stores, see the [parent harness](../README.md) and run its arm4, arm5 and arm6 with the selected data, local embeddings, a separate output directory and zero reader repeats. The parent harness requires an OpenAI API key. RAW_STORES and STORES can both point to that directory's stores subdirectory. A fresh build can have a different graph coverage distribution. The eligibility audit is specific to the original 60 stores. Use the committed IDs for replication on a fresh build.
