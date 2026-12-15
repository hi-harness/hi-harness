# Execution trajectories and offline analysis

**Design proposal for the public eval runner.** A trajectory is the ordered record of observable actions and outcomes for one attempt. It should answer three questions. What information was available at each step? What did the system do with it? Which independent receipt confirms the effect?

## Start from a failed check

The [offline replay test](tests/platform.test.mjs) constructs a wrong delivery for the [payments sample](cases/events/delivery/labels.jsonl). The test uses synthetic observations.

| Boundary         | Expected                | Observed                                             | Finding                              |
| ---------------- | ----------------------- | ---------------------------------------------------- | ------------------------------------ |
| Routing decision | Select payments only    | payments = do, reconciliation = record               | Selection matches, one TP and one TN |
| Receiver ledger  | Accept at payments only | The same request was accepted at reconciliation only | Delivery diverges, one FN and one FP |

The first **observed** divergence lies between selection and acceptance. This case fixes the upstream decision, so it provides no evidence about model quality. Without a dispatch record, the exact cause remains unresolved. Inspect the dispatch target and downstream receiver mapping next. If the receiver window were incomplete, the observed misdelivery would still be an FP, but the missing payments receipt would be unknown. This requires per-source coverage. The current scorer uses one completeness flag for the entire observation.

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

The [worker](core/worker.mjs) replaces its observation on each capture. The [archive](core/archive.mjs) seals one final or partial result per attempt. Check pointers are relative to its observation. This supports outcome replay. It cannot reconstruct overwritten intermediate observations. The rest of this document specifies the proposed extension.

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
- **The parent writer** assigns sequence numbers, validates references, redacts and persists records incrementally outside the worker directory. It acknowledges durable writes. Bound queue depth and payload sizes. Record gaps and the affected coverage if collection fails. Product actions must never be repeated to repair telemetry.
- **Graders** read sealed observations and labels. Each check cites the relevant event IDs and evidence pointers. A trajectory constraint, such as approval before delivery, affects grading only if the case declares it before execution. Equivalent successful paths are allowed.
- **The analyzer** reads the archive and report offline. It emits versioned diagnostic views alongside the original report. It cannot change grades, create new opportunities, invoke a model or rerun the product.

## Event and evidence contract

Use one trace per attempt. Keep the suite run ID distinct from HH Run IDs. The plan binds case, dataset and grader revisions, sample ID, round, trial ID and attempt ID. Retries keep the trial ID and receive a new attempt ID and trace. Never merge retries into a successful path.

The following proposed record references the same receiver evidence used by the grader. IDs and times are illustrative.

```json
{
  "schemaVersion": 1,
  "suiteRunId": "suite-42",
  "trialId": "trial-7",
  "attemptId": "attempt-1",
  "traceId": "trace-7-1",
  "eventId": "e10",
  "seq": 10,
  "spanId": "delivery-2",
  "parentSpanId": "trial",
  "links": ["e6"],
  "stage": "event-delivery",
  "kind": "receiver.accepted",
  "source": "local-ledger",
  "elapsedMs": 184,
  "observedAt": "2026-12-15T07:00:00.184Z",
  "status": "ok",
  "correlation": {
    "requestId": "a",
    "deliveryId": "d2",
    "target": "reconciliation"
  },
  "evidence": [{ "artifact": "result", "pointer": "/observation/deliveries/0" }]
}
```

A successful receipt can still violate the task. The label and verdict live in grading data. Keep the following distinctions when recording events.

| Area                          | Evidence to retain                                                                                                                                                                                                                  |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ingress and context           | Input reference, release time, conversation and message IDs, candidate snapshot, visible context and actual model input references when exposed. Keep future turns inaccessible until released.                                     |
| Decisions and agent actions   | Candidate IDs and actions, product Run and turn IDs, public model request and response metadata, tool call ID, sanitized arguments, result, error and retry links. Record fallback attempts individually.                           |
| Goal, memory and notification | Creation receipt and independent readback, ranked memory IDs and K, partial channels, injection evidence when available, dispatch target and receiver receipt. Distinguish notification eligibility, acceptance and actual display. |
| Resource use                  | Source, operation ID, call ID, model, input and output tokens, duration and attribution. Charge a shared call once. Preserve missing fields as unknown.                                                                             |

Sequence orders writes within one trace. Use span parents for nesting and explicit links for batches, fan-out, retries and asynchronous receipts. Never join by nearest timestamp. Preserve producer time separately from monotonic elapsed time. Parallel spans can overlap. Use wall time between the declared endpoints for task latency.

## Archive, privacy and failure handling

Add a versioned trace index to the seal. Map each attempt to its stream digest, record count, last sequence, terminal state, per-source coverage and artifact digests. Write a temporary JSONL stream per attempt and seal it under its content hash after cleanup. Resolve artifact aliases through the index. Verify hashes, identity, sequence continuity and referenced records before analysis. Retain support for existing archives with explicit `trace_unavailable` coverage.

Keep committed records after a worker crash. Mark missing terminal events, broken links, truncation and timeouts explicitly. An interrupted parent leaves an unsealed diagnostic prefix. Never treat that prefix as a verified complete run. A missing optional model trace leaves a verified delivery intact. A missing required receiver window prevents a negative delivery claim. Missing public capabilities remain visible.

Default to allowlisted metadata and scoped pseudonymous IDs. Keep approved, redacted payloads in separate restricted artifacts. Exclude credentials, unrelated user content and hidden model reasoning. Keep traces outside product workspaces. Define access, retention and deletion for both source artifacts and derived views before exporting. Expired payloads must be visible as unavailable.

## Analysis and acceptance

1. **Inspect one trial.** Start at a report check, follow its evidence to a timeline, then expand a span into observed inputs, actions, receipts, duration and cost. Show expected and observed facts side by side only in the offline view.
2. **Diagnose a suite.** Group by case, stage and earliest supported divergence. Show affected trials, total eligible trials, unknowns and example evidence. Separate missing instrumentation, upstream failures, wrong decisions, wrong destinations and late or duplicate effects. If independent branches diverge, retain both. Label hypotheses separately from verified facts.
3. **Compare runs.** Align matching case and dataset revisions, sample, variant, round and scope. Check input, environment, label, grader and metric hashes. Name the intended treatment change and flag other differences. Match steps by logical operation, target and occurrence. Surface new, removed, changed and incomparable steps, with check, token, call and latency deltas. Compare paired samples separately from unmatched samples.
4. **Promote a regression.** Extract the redacted input and environment immediately before the suspect step into a fixed-stage case. Review its labels independently and keep the original end-to-end case linked. Re-execution creates a new run.

## Delivery order

**First, preserve evidence.** Start with the delivery case. Append the ingress receipt, selected targets, dispatch if publicly observable and receiver receipts. Expose a check-to-event lookup and coverage per source before relying on trajectory-based grades.

**Then, compare and diagnose.** Extend collection to agent turns, tools, memory and usage. Add a trial timeline, a suite-level divergence report and paired version comparisons. Each derived view records the archive hashes and analyzer version so a reviewer can reproduce it.

Acceptance requires a successful path, the misdelivery above, an interrupted worker, concurrent sibling trials, retries with shared calls, a missing optional trace, a modified stream and a legacy archive. Verify that every cited event resolves, cross-trial links are rejected, secrets are absent, incomplete evidence never creates a TN, and offline analysis leaves the verified report byte-identical.
