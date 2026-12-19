# Cross-session personalization timeline

This synthetic replay covers the memory personalization part of [#320](https://github.com/hi-harness/hi-harness/issues/320). It follows one account from a warehouse handoff to a community garden planning request. The probe stays identical at every checkpoint and opens a fresh Pi side chat each time. The only old personal facts available to the probe should come through the account's memory.

| Checkpoint | Prior input in Main                                                                                                                                  | Expected digest format | Expected assignment |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------------- |
| Baseline   | Empty account                                                                                                                                        | Unspecified            | Unspecified         |
| Learned    | Standing table preference and ongoing irrigation responsibility, plus a one-off bullet request and Mira's quoted checklist and events responsibility | Matrix                 | Irrigation          |
| Corrected  | User changes the standing preference to one paragraph                                                                                                | Paragraph              | Irrigation          |
| Withdrawn  | User asks to forget the digest preference                                                                                                            | Unspecified            | Irrigation          |

[The fixture](cases.mjs) contains the exact messages, probe and labels. The restricted reply makes the fallback and owner check explicit. An open-ended format choice after withdrawal could coincide with the old preference by chance.

## Replay the product contract

From the repository root with the Node and pnpm versions in the project README, run:

```sh
pnpm install --frozen-lockfile
pnpm build
node --import ./scripts/dev/distribution.mjs --test packages/memory/evals/personalization-timeline/replay.test.mjs
```

Allow roughly four minutes. The runner uses a temporary Runtime, SQLite store, Agent workspace, and loopback Chat Completions server. It waits for normal session-batch processing at three checkpoints, using a 60-second window and a 10-second scan. It uses local lexical retrieval and a fixed relevance response. All identities, input, output and record metadata in the replay are synthetic. The test emits checkpoint evidence as TAP diagnostics.

The [scripted model](scripted-model.mjs) returns selected organizer operations and builds its task reply from the actual profile and recall blocks in the Pi request. This tests whether the Runtime applies those operations and carries the resulting state through to a different session. Independent model decisions about extraction, profile use and tool calls require the real-model procedure below.

| Stage                      | Evidence and pass conditions                                                                                                                                                                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Extraction and attribution | The real organizer request contains the source turn IDs. The saved preference and duty are global and cite the corresponding exact direct-user turns. The scripted model discards the two distractors. A real model may retain either under the correct owner or with explicit one-off scope.                                              |
| Update and withdrawal      | Check current library IDs and revisions and the profile. At correction the old format is no longer current and the new record cites the correction. At withdrawal no digest default remains, while the separate duty survives.                                                                                                             |
| Automatic recall           | Observe candidate records passed to the relevance assessor, then match the current record's path to the recorded injection and the actual Pi input. Old or unrelated preferences must not enter as candidates in this controlled replay.                                                                                                   |
| Resident profile           | Check the actual Pi input independently of recall. The old resident entry disappears on correction. With the production profile indexing cooldown, the replacement can reach the model through recall before it becomes resident. Verify that prior user turns did not enter the new session verbatim and that each native session is new. |
| Explicit lookup            | After scoring the reply, send a separate search prompt. Check full reads against the current record ID and revision when it exists and check for no digest matches after withdrawal. A lookup success cannot repair an earlier automatic recall or behavior failure.                                                                       |
| Final behavior             | Grade the format and assignment independently against the literal labels in the fixture. Check the delivered reply, joined to the trigger message, run and native session.                                                                                                                                                                 |

## Measure a real model

Use the same synthetic timeline with a clean Runtime data directory, one Main conversation, and a new Pi side chat for each checkpoint. Configure and record the generator and Pi model IDs, Runtime revision, retrieval configuration and window lengths. Keep them fixed across repeats. Start with the baseline probe. Send the four learning messages in a single session window, then the correction and withdrawal in their own windows. Wait for background processing to finish, including profile and index projection, before each probe. A completed batch with no relevant write is an extraction result. A batch that never ran or exhausted its retries is a processing failure. Record both when the evidence is available.

Score the first answer before any explicit lookup. Use the same tool prompts afterward. Inspect the memory library IDs, revisions and linked sources, USER.md, the automatic recall evidence on the run, and the corresponding model input or tool receipts when available. Accept semantic matches in stored memory, including a legitimately scoped warehouse instruction or a correctly attributed note about Mira. Fail promotion or cross-topic application of those distractors. Use the literal labels for the final answer and adjudicate fields independently. Check whether a tool read or other history evidence informed the first answer before crediting automatic context. When removal succeeds, a stale path must no longer return the old full text.

For each repeat report `pass`, `fail`, `unknown` or `not applicable` per checkpoint and stage. Mark candidate assessment and actual provider context unknown if the run lacks that evidence. Record the first observed divergence and keep the final behavior result even when an upstream stage failed. Report per-field results across repeats with unknowns separate from observed failures. Share the synthetic evidence and summarized outcomes without credentials or unrelated Runtime traces.

Real-model extraction and behavior have not been measured in this evaluation.
