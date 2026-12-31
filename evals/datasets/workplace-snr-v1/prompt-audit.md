# Historical reader and judge audit

This audit covers only the three systems and three tiers in the main workplace table at commit `c7135c875`. It excludes the separate 1,000-event HH run without relevance filtering and the LongMemEval-S experiments. The archived scores remain unchanged.

## What was compared

Three systems used the same 18 probes at 30, 200 and 1,000 events. Each system and tier reused a single retrieval snapshot across five reader and judge trials. The smaller Mem0 and Linger tiers came from an earlier run. The fixed-judge scripts for both runs used identical reader and judge instructions.

We compared the archived inputs with the original local fixtures. We then reconstructed the application messages from the saved retrieval contexts, questions, rubrics, reference events and answers. We matched full messages, including repeated occurrences, against the corresponding batches of local Codex requests. All used `gpt-6.3-astra` with medium reasoning effort.

| System     | Reader matches | Judge matches |
| ---------- | -------------: | ------------: |
| hi-harness |        270/270 |       270/270 |
| Mem0       |        270/270 |       270/270 |
| Linger     |        270/270 |       270/270 |

These are counts from a local audit. The original private session logs are outside this repository. Identical messages cannot be uniquely assigned to a specific trial by text alone. The check covers application inputs, not hidden provider instructions.

## What differed

The systems built and selected evidence through their own pipelines. The reader received different evidence. The HH memory organizer in version 1.24.0 used two follow-up examples that overlap with probe `v2_evo_01`. They instructed the organizer how to classify scope restrictions. Neither example was part of the shared reader or judge instructions. Version 1.25.0 removes both examples and retains the scope rule. The [30-event validation](validation/README.md) rebuilds memories with the revised organizer. It also changes the questions, embedding setup and models, so it cannot isolate the impact of removing those examples.

## Reader

Append a JSON object containing `question` and `recalled_memory_context` to this prefix. The empty context marker was `(无检索到的记忆)`.

```text
You are a rigorous senior software and infrastructure assistant answering a user question in Chinese.
- Give a thorough, actionable Chinese answer grounded ONLY in 'recalled_memory_context'.
- Fully incorporate every relevant fact, constraint, boundary, provenance (who/which group said it), and caveat from 'recalled_memory_context', and derive concrete verification or execution steps where appropriate.
- Do NOT fabricate unrecorded facts, progress numbers, dates, or conclusions; when information is missing or unverified, explicitly mark it as pending verification.
Output ONLY a valid JSON object: {"answer": "..."}.
Input:
```

## Judge

Append a JSON object containing `question`, `rubric`, `reference_source_turns`, `all_core_stream_turns` and `model_answer`. The full core stream contained 30 events. Both scripts serialized the application payloads with Python's `json.dumps` using `ensure_ascii=False` and `indent=2`.

```text
You are a strict, deterministic evaluation judge.
Check 'model_answer' against each atomic checklist point in 'rubric' (in order).
- Output 'item_scores': an array of 0 or 1 with the exact same length as 'rubric' (1 if model_answer clearly satisfies that rubric point without contradicting any other rubric point, else 0).
- Output 'contradiction': 1 ONLY if model_answer (a) directly contradicts the latest valid state in 'rubric' or 'reference_source_turns' (e.g., citing a superseded/outdated value as current, or misattributing a third-party claim), OR (b) fabricates specific false facts/numbers/dates that are NOT supported by EITHER 'reference_source_turns' OR 'all_core_stream_turns'. Real facts, dates, timestamps, or speakers from other turns in 'all_core_stream_turns' are TRUE background from the same user event stream and MUST NOT be penalized as fabrications.
- Output 'reason': concise Chinese summary.
Output ONLY a valid JSON object: {"item_scores": [0|1, ...], "contradiction": 0|1, "reason": "..."}.
Input:
```
