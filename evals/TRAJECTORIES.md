# Execution trajectories and offline analysis

**Collection contract for the public eval runner.** A trajectory is the ordered record of observable actions and outcomes for one attempt. It should answer three questions. What information was available at each step? What did the system do with it? Which independent receipt confirms the effect?

## Start from a failed check

The [offline replay test](tests/platform.test.mjs) constructs a wrong delivery for the [payments sample](cases/events/delivery/labels.jsonl). The test uses synthetic observations.

| Boundary         | Expected                | Observed                                             | Finding                              |
| ---------------- | ----------------------- | ---------------------------------------------------- | ------------------------------------ |
| Routing decision | Select payments only    | payments = do, reconciliation = record               | Selection matches, one TP and one TN |
| Receiver ledger  | Accept at payments only | The same request was accepted at reconciliation only | Delivery diverges, one FN and one FP |

The first **observed** divergence lies between selection and acceptance. This case fixes the upstream decision, so it provides no evidence about model quality. Without a dispatch record, the exact cause remains unresolved. Inspect the dispatch target and downstream receiver mapping next. If the receiver window were incomplete, the observed misdelivery would still be an FP, but the missing payments receipt would be unknown. This requires per-source coverage. The delivery adapter checkpoints routing before delivery begins and records each accepted target. The scorer keeps these facts even if a later step times out.

**What works today.** Run the offline suite in the [guide](README.md#run-a-selection) and verify its archive with the score command. The following example reads a real local result. The normal offline run should deliver correctly.

```sh
node --input-type=module - "$scratch/run" <<'JS'
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
const load = async file => JSON.parse(await readFile(join(process.argv[2], file), 'utf8'));
const { trials } = await load('report.json');
const trial = trials.find(t => t.caseId === 'events.delivery' && t.sampleId === 'payments');
const record = await load('evidence/' + trial.evidence + '.json');
console.table(trial.checks.map(({ stage, unitId, expected, observed }) =>
  ({ stage, unitId, expected, observed })));
console.log(record.observation.evaluation.decisions, record.observation.deliveries);
JS
```

## Two channels per attempt

| Channel     | Question                    | Observations                                                                                                                                                                                                                                  |
| ----------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| engineering | Did the eval run correctly? | Queue, admission, worker, environment setup, adapter execution, observation checkpoints, cleanup, cancellation, timeout and terminal outcome.                                                                                                 |
| agent       | What did the subject do?    | Correlated Main Run, public tools and results, memory injection when reported, model operations and calls when exposed, decisions, receipts, readbacks and projections. Fixed upstream actions and local receivers are identified explicitly. |

The two channels share a sequence and monotonic clock in one JSONL journal per attempt. A setup failure may produce only engineering events. A successful HTTP request does not establish a correct decision. Agent events describe the observed public boundary, including deterministic stages. The adapter cannot see labels. The journal never receives raw prompts, tool arguments, response bodies, memory content, authorization headers or local paths. Treat identifiers and the separate plan and evidence files as sensitive.

```sh
node evals/run.mjs trace --out "$scratch/run" --case events.delivery --sample payments
node evals/run.mjs trace --out "$scratch/run" --channel engineering
trialId=$(node -p 'require(process.argv[1]).trials[0].trialId' "$scratch/run/report.json")
node evals/run.mjs trace --out "$scratch/run" --trial "$trialId" --channel agent
```

The reader verifies the archive before filtering. The report and the two channels join on trial and attempt IDs. Each stream is indexed alongside its sealed result digest. The final observation remains the grading input. Trace gaps do not turn missing evidence into negative examples. Legacy runs have `trace_unavailable`. The following analysis, causal diagnosis and cross-version comparisons are future work.

## Where traces belong

```mermaid
flowchart LR
  P[Execution plan] --> W[Worker]
  W --> A[Public adapter]
  W -->|lifecycle| T[Parent trace writer]
  A -->|observations and receipts| T
  T --> S[Sealed attempt archive]
  S --> G[Offline grader]
  L[Labels] --> G
  G --> M[Metrics and report]
  S --> X[Offline analyzer]
  M --> X
  X --> V[Timeline, diagnosis and version diff]
```

- **Producers** receive an append-only recorder scoped to a trial and attempt. The scheduler emits queue, admission and cancellation events. The worker emits setup, execution and cleanup boundaries. Adapters emit only facts available through public APIs or declared receivers. No product-specific tracing hooks, private tables or answers enter the execution path.
- **The parent writer** stamps and appends small allowlisted records outside the worker directory as IPC events arrive. A parent crash leaves an unsealed diagnostic prefix. Writes are serialized asynchronously per active attempt. An invalid event leaves an explicit gap. A journal write failure marks that attempt trace_write_failed in the evidence and index. Its diagnostic prefix stays unverified. Other attempts still seal when the output directory can store evidence and the seal. Never replay a product action to repair telemetry.
- **Graders** consume the final or partial observation with its existing evidence pointers. Both score and trace verify journal integrity. Neither requires a live environment.
- **A future analyzer** can join checks to the journal offline. Automatic diagnosis, version comparisons and step replay remain out of scope for collection.

## Version 1 on disk

The manifest identifies the schema and suite run. The seal indexes `traces/<attemptId>.jsonl` in plan order alongside the evidence hashes. Each successfully written entry records trial ID, attempt ID, counts for total and agent events, terminal execution status and SHA-256 of the exact stream bytes. Both readers verify identity, digest, channel, sequence, monotonic time, counts and terminal status. Checksums assume a trusted seal.

The following abbreviated pair shows how an action and its engineering checkpoint share one timeline. IDs and times are illustrative.

```jsonl
{"suiteRunId":"s1","trialId":"t1","attemptId":"a1","seq":7,"channel":"agent","kind":"event.ingested","atMs":123,"observedAt":"2026-12-15T07:00:00.123Z","fields":{"requestId":"payments","eventId":"e1","status":"persisted"}}
{"suiteRunId":"s1","trialId":"t1","attemptId":"a1","seq":8,"channel":"engineering","kind":"observation.captured","atMs":124,"observedAt":"2026-12-15T07:00:00.124Z","fields":{"checkpoint":1,"digest":"..."}}
```

- Sequence is parent receipt order within one attempt. `atMs` is relative to the suite writer start. Use `sourceTime` and `messageSeq` for public Run history read after completion. Join tools by Run and call ID, decisions by request, question and target, and receipts by delivery and request. Never infer a causal edge from nearby timestamps.
- Checkpoint hashes record that a capture occurred. Intermediate facts are emitted explicitly by the adapter. The archive does not keep a copy of each raw snapshot. Agent events are capped at 1,024 per attempt. The engineering event `trace.truncated` and the query flag `truncated` indicate overflow. An empty agent channel can mean that execution never began.
- Main records status and tool count changes while polling. After Goal readback and usage collection, a public `chat.run` read with a one-second budget gathers message metadata, injected memory IDs and tool names, IDs and result status. This diagnostic read is included in adapter time, outside the business latency measurement. A mismatched conversation, Run or human trigger produces `run.unavailable`. A killed worker may leave only earlier summary events.
- `model.operation` totals and `model.call` details overlap. Missing operation or call data produces explicit gap events. The public API determines visibility. Tool counts do not measure provider calls. Unrelated and background Runs are excluded.
- Only trusted adapters choose event names. Use the scalar allowlist in [schema.mjs](trajectories/schema.mjs). Keep raw bodies, errors and secrets out of these fields. Use synthetic identifiers. Private plan, grading and evidence artifacts have their own data retention requirements.

## Proposed offline analysis and acceptance

1. **Inspect one trial.** Start at a report check, follow its evidence to a timeline, then expand a span into observed inputs, actions, receipts, duration and cost. Show expected and observed facts side by side only in the offline view.
2. **Diagnose a suite.** Group by case, stage and earliest supported divergence. Show affected trials, total eligible trials, unknowns and example evidence. Separate missing instrumentation, upstream failures, wrong decisions, wrong destinations and late or duplicate effects. If independent branches diverge, retain both. Label hypotheses separately from verified facts.
3. **Compare runs.** Align matching case and dataset revisions, sample, variant, round and scope. Check input, environment, label, grader and metric hashes. Name the intended treatment change and flag other differences. Match steps by logical operation, target and occurrence. Surface new, removed, changed and incomparable steps, with check, token, call and latency deltas. Compare paired samples separately from unmatched samples.
4. **Promote a regression.** Extract the redacted input and environment immediately before the suspect step into a fixed-stage case. Review its labels independently and keep the original end-to-end case linked. Re-execution creates a new run.

The next step is per-source coverage and check-to-event links. Preserve partial receipts when a separate source is unavailable. Include interrupted workers, concurrent trials, duplicate deliveries and independent failures in the acceptance set before grading intermediate steps.
