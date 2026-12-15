# Evaluating HH through public interfaces

An event can be judged correctly and still go to the wrong recipient. A scoring system needs separate evidence for those two outcomes. The runner freezes the opportunities to act before it starts HH, then measures each observed outcome against that list.

Read the [trajectory and analysis design](TRAJECTORIES.md) for a worked example of tracing a failed delivery back to the decision and receipt.

## Run a selection

From a checkout with the locked dependencies installed, build the public workspace once. The offline suite starts local services and uses synthetic data. It requires no model credentials.

```sh
pnpm typecheck
node scripts/build/copy-assets.mjs
node evals/run.mjs suite --list
node evals/run.mjs suite --list --suite memory --stage memory-recall
scratch=$(mktemp -d)
node evals/run.mjs suite --suite offline --parallel 2 --out "$scratch/run"
node evals/run.mjs score --out "$scratch/run"
node evals/run.mjs trace --out "$scratch/run" --case events.delivery --sample payments --channel agent
pnpm eval:check
pnpm eval:test
```

Select by repeated --case, --suite, --scope, --stage or --tag. Values for one filter form a union. Different filters intersect. A stage filter selects whole cases so related checks retain their denominators. Unknown names and empty selections fail before execution. Use --repeat for independent rounds. Every run requires a new output directory. The suite exits nonzero if any trial did not pass or a journal reported a collection error. Check the saved report for partial results. Score verifies and prints a report regardless of business outcomes.

## How to review the design

```mermaid
flowchart LR
  C[Cases and datasets] --> P[Catalog and plan]
  P --> E[Execution plan]
  E --> W[Scheduler and workers]
  W --> A[Environments and adapters]
  A --> S[Sealed evidence]
  P --> L[Grading plan]
  L --> G[Offline graders]
  S --> G
  G --> R[Metrics and report]
  W -->|engineering| T[Trace writer]
  A -->|agent| T
  T -->|sealed journals| S
  S -. verified trajectories .-> X[Offline analysis]
  R -. checks .-> X
```

Solid arrows show the runner. Dashed arrows show planned offline diagnosis. Every suite records [engineering and agent execution traces](TRAJECTORIES.md#two-channels-per-attempt). Use trace with --channel engineering or --channel agent, or omit the channel to see both in order. Select a trial with --trial or filter by --case and --sample. Trace reads the sealed archive offline and never calls HH.

- The CLI composes the modules. Discovery reads data and hashes trusted modules without evaluating case code. The scheduler handles concurrency and cancellation. It knows no HH product concepts.
- Each worker receives a single execution record over IPC. It opens the declared environment, calls the adapter and closes the handle in a finally block. The parent owns the temporary directory and enforces setup, execution and cleanup timeouts. Each trial uses a fresh home and data root. No labels, grader parameters or sibling samples are sent to workers.
- The environment owns initialization and cleanup. Adapters drive the public SDK or exported package interfaces. Storage is supplied to the services that require it. Evidence comes from public responses and receiver receipts. There are no product hooks, private table queries or injected system prompts.
- Scoring runs in another process after workers exit. It verifies the frozen plans and content-addressed evidence, then calls the selected grader for each opportunity. Scoring verifies the recorded runner and helper source hashes under core, trajectories, graders, adapters and environments. These hashes cover eval JavaScript only. They do not pin package builds, third-party services or models. Use the matching checkout for older scoring versions. The manifest records the Git revision and dirty state when available, or null in an exported tree. No archive code is executed.
- Use a trusted checkout and private output location. Hash checks catch changes relative to the seal. A separate working directory does not provide an OS sandbox. Run live agents only with a disposable isolated profile whose permissions exclude the checkout, credentials unrelated to the trial and the archive.

## Cancellation and diagnosis

Workers get 30 seconds for setup and the declared observation window plus three seconds for execution. A timeout or cancellation requests an abort and allows three seconds to enter cleanup. Cleanup has its own ten-second budget. The first stop reason stays on the trial, while engineering events record any forced shutdown. Forced termination targets the worker process group on POSIX and the process tree on Windows. Processes that deliberately detach from the group may escape.

Check trial diagnostics and engineering events for the phase, local source file and line, error class, recognized error code, HTTP status and known failure hint when available. Raw messages and stacks can contain credentials and are excluded. Optional Main usage and Run detail failures appear as trace gaps.

The root workspace check enforces public package imports in eval modules. The root check and full check run TypeScript with checkJs over the runner, adapters, environments, graders and trace implementation. Both the daily and full test paths include the eval tests.

## What each path measures

| Case                    | Boundary                                                                                                   | Interpretation                                                                                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| goals.board             | End-to-end public Goal creation and list readback on a fresh HH Runtime                                    | Measures the explicit user action up to the Goal board API.                                                                                                     |
| goals.main              | End-to-end Main message, matching human-triggered Run and Goal readback                                    | Measures autonomous creation. This path never pre-creates the requested Goal.                                                                                   |
| events.judge            | Event Decision service with an HTTP JEV provider                                                           | Measures do, wait and record separately per candidate. The two prompts adapt synthetic examples from [#263](https://github.com/hi-harness/hi-harness/pull/263). |
| events.delivery         | Real event ingestion, inbox and delivery with fixed upstream actions, immediate flush and a local receiver | Measures selection and receipt independently. A receiver receipt stops at acceptance.                                                                           |
| notifications.attention | Public attention projection with frozen conversation snapshots                                             | Tests banner eligibility at the time boundary. OS delivery and user reads remain unobserved.                                                                    |
| memory.create           | Explicit document write followed by public readback                                                        | Tests persistence. Automatic extraction requires a separate case.                                                                                               |
| memory.keyword          | Public memory service using a fixed corpus and keyword-only retrieval                                      | Measures top-1 against the labeled corpus, including a no-answer query.                                                                                         |
| memory.recall           | Public Memory SDK on an isolated Gateway with the same corpus and labels                                   | Includes the product recall pipeline. A partial result, including an unavailable reranker, remains unknown.                                                     |

For events.judge, set HH_EVAL_JEV_URL to a trusted JEV endpoint. For goals.main, set HH_EVAL_RUNTIME_CONFIG to a dedicated HH runtime profile file and HH_EVAL_PROFILE to the profile ID. Those dependencies are opt-in. Missing configuration records not_executed. Running with no filters selects all cases, including live ones. The integration tests use HTTP fixtures for Main and JEV, and exercise the real local Runtime for the offline Goal board.

## Add a case

Copy [events/delivery](cases/events/delivery) under cases/ and assign a new ID. No registry edit is needed for existing capabilities.

| File             | Responsibility                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------- |
| case.json        | Stable ID, revision, suites, optional tags, scope, adapter, environment path, dataset, grader revision and timing window. |
| environment.json | Builder and initial facts or explicitly replaced dependencies.                                                            |
| inputs.jsonl     | One object with id and input per line.                                                                                    |
| labels.jsonl     | One object with the same id and a list of checks. Each check fixes stage, unitId, predicate and expected boolean.         |

Local files are confined to the case directory. For reuse, dataset.shared points to a versioned directory under datasets/. Inputs come from that directory. Set dataset.sharedLabels to true to share labels too, as in [notes-v1](datasets/notes-v1). Joined IDs must match exactly. Each E2E sample must declare at least one check with stage task. Bump dataset and case revisions when changing the contract. Add a new trusted grader under graders/ when the evidence needs a different interpretation. It exports a numeric revision and a pure grade function returning observed, evidence pointers and optional diagnostics.

## Reading the report

The trial identity includes case and dataset revisions, sample ID, round, trial ID and attempt ID. There is no retry on a business failure. The report keeps pass, fail, unknown and not_executed separate. Confirmed end-to-end completion divides passing positive trials by all planned positive trials. Never use the number of green component tests as an agent success rate.

Node metrics group opportunities by case, scope, stage and predicate. Each row separates not_executed from unknown. Executed opportunities equal planned minus not_executed. Coverage divides known outcomes by executed opportunities. The plannedCoverage field keeps the fraction of all planned opportunities with known outcomes. Undefined denominators produce null.

Adapters may explicitly close a stage in completeByStage or confirm individual targets in observedUnits. A later timeout preserves those facts. For example, a complete routing decision can coexist with a partial delivery window. Count observed receipts and keep unobserved targets unknown until the window closes. Adapters without finer evidence use the overall completeness flag. Duplicate receipts are separate violations. Undefined ratios are null. The cost section distinguishes queue, setup, execution and endpoint latency. Operation token totals take precedence over their calls. Request attempts are deduplicated by operation and call ID. Missing measurements stay null, with known lower bounds reported separately. Main usage is limited to the correlated Run. Other operations and shared work are outside that boundary.
