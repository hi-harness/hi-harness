# Workplace memory evaluation

How often can a system answer a question about earlier messages when more conversations compete for attention? Each system builds its own memory, retrieves evidence, and sends that evidence to a shared answer model. A separate model checks the answer against the original events.

The [new 30-event pilot](validation/README.md) checks the full path on one synthetic timeline, with a shared embedding model for hi-harness and Mem0 and the default hi-harness graph enabled. Only that tier has been run with the new questions. The table below belongs to the earlier dataset.

## Historical results

The original timeline spans a 180-day window. The 200-event tier preserves the 30 core messages and adds 170 workplace distractions. The 1,000-event tier preserves those 200 in order and adds 65 workplace distractions and 735 other background events. Every tier uses the same 18 questions and 66 checklist items.

| Historical strict pass rate |     30 events |    200 events |  1,000 events |
| --------------------------- | ------------: | ------------: | ------------: |
| hi-harness                  | 85.56% ± 4.97 | 76.67% ± 7.24 | 68.89% ± 3.04 |
| Mem0                        | 67.78% ± 4.65 | 65.56% ± 2.49 | 57.78% ± 3.04 |
| Linger                      | 75.55% ± 4.97 | 51.11% ± 4.65 | 27.78% ± 3.93 |

Each cell reports the mean and sample standard deviation in percentage points over five rounds. One retrieval snapshot per system and tier fed all five rounds. An answer had to meet every checklist item without a contradiction. The shared reader and judge both used `gpt-6.3-astra` at medium effort. The [prompt audit](prompt-audit.md) explains how 810 reader inputs and 810 judge inputs were checked.

The original results describe this timeline. All core messages were at most 136 characters, while the shortest distractor had 142 characters. That creates a shortcut even though we have no evidence the products explicitly used it. Two examples in the hi-harness organizer overlapped with one question. The new organizer removes the examples. The old comparison also used different embeddings and disabled the hi-harness graph. Changes in question difficulty, models and input data prevent attributing a score difference between these datasets to any single change.

## Replay the historical table

Run `python3 replay_history.py` from this directory. It reads the [810 per-question decisions](historical-scores.jsonl) and the tier rubrics, checks for missing or duplicate cases, and recomputes both strict and partial-credit scores in [results.json](results.json). It reproduces the historical rounding order. The original generation logs are outside this archive. No model calls are made during replay.

For new inference, the [pilot](validation/README.md) has separate inputs, native adapters, per-question evidence, answers, judge decisions and model usage.
