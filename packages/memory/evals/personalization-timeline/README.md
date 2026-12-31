# Cross-session personalization timeline

This synthetic [#320](https://github.com/hi-harness/hi-harness/issues/320) replay checks how a user preference reaches a fresh session. A single statement should be available on demand. A second independent statement can promote a high-confidence general preference into the resident profile. A new session should then see it only once. A responsibility specific to the Field Support team stays in the library throughout.

## Timeline

The [fixture](cases.mjs) starts with a warehouse handoff. After each checkpoint a fresh Pi side chat gets the same community garden task involving Field Support. The question names neither the expected format nor the assignment.

| Checkpoint | Direct user input in Main                                                             | Digest in the new session  | Field Support duty    |
| ---------- | ------------------------------------------------------------------------------------- | -------------------------- | --------------------- |
| Baseline   | No history                                                                            | Unknown                    | Unknown               |
| Learned    | Table preference and team responsibility, one temporary request and a quote from Mira | Table via recall           | Irrigation via recall |
| Confirmed  | User independently confirms the default in different words                            | Table via profile only     | Irrigation via recall |
| Corrected  | User replaces the default with a single paragraph                                     | Paragraph via profile only | Irrigation via recall |
| Withdrawn  | User asks to forget the digest preference                                             | Unknown                    | Irrigation via recall |

In the scripted replay, the first preference has confidence 0.9 and one source. It clears the confidence threshold of 0.85 but needs a second independent trusted source for promotion. The confirmation merges into that record. A direct correction can replace a visible profile entry immediately. At the learned checkpoint, an unrelated conversion request in another fresh chat must receive neither memory.

## Run the replay

From the repository root with the supported Node and pnpm versions, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
node scripts/build/copy-assets.mjs
node --import ./scripts/dev/distribution.mjs --test packages/memory/evals/personalization-timeline/replay.test.mjs
```

Allow about five minutes. The replay configures 60-second session windows and 10-second scans for its four teaching batches. The 90-second deadline bounds each wait for a write or deletion. The test checks promotion separately once the record has been saved.

The Runtime, SQLite store, background processing, local lexical retrieval, Pi session and explicit tools run against a temporary account. A loopback provider scripts the organizer and replies. A fixed relevance assessor accepts candidates. The organizer deliberately ignores the one-off instruction and third-party quote. The answer fixture reads the supplied profile and recall blocks. The emitted labels make delivery errors observable. This checks the product contract and cannot establish real-model accuracy.

## Evidence

- Match the organizer input to direct user turn IDs. Check exact quotes, the edited record's ID and revision, conflict replacement and deletion. The unrelated responsibility must survive.
- Inspect USER.md, the relevance candidates, injected paths, actual Pi input and first reply separately. The new session must not receive raw teaching messages. Retired formats, the temporary bullet request and Mira's preferences must stay out.
- Probe explicit search and full reads only after the first answer. Match the current ID, revision and content. Both replaced and withdrawn paths must return `not_found`.
- Use checkpoint diagnostics to correlate the trigger message, native session, run, active record, evidence IDs, recall paths and tool results.

## Collect a real-model trace

The [pilot](pilot.md) includes the actual replies from one run. Use the same build steps above and an authenticated Codex installation with access to `gpt-6-luna`. The following command sends synthetic inputs to the model and consumes quota. Use a new local file outside the repository. The script refuses to overwrite files and caps the run at 18 inference calls.

```sh
node --import ./scripts/dev/distribution.mjs packages/memory/evals/personalization-timeline/live.mjs "${TMPDIR:-/tmp}/personalization-$(date +%s).jsonl"
```

The Runtime sends its organizer and index prompts to Luna through an isolated inference connection. Only teaching sessions are eligible for writes. Acknowledgements and titles are fixed. Each fresh session sends Luna the final Pi user message with the actual profile, recall and question. The reader sees neither the scripted answers nor the full Pi system prompt and tools. The relevance assessor still accepts every candidate. This isolates memory generation and use from relevance filtering.

Each line records an inference (prompt, output, timing and usage) or an observation (stored records, evidence, injected memories, session, run and reply). A `projection_unverified` line means the collector could not confirm a change in the library and profile before asking the next question. Treat that checkpoint as inconclusive. A successful exit verifies trace collection and reply delivery only.

For manual review, compare the answer with both columns in the timeline. Look for a real table or paragraph and a concrete irrigation assignment. Before learning, check whether the answer admits uncertainty about both the format and the role. After withdrawal, check the format independently of the surviving duty. Check the unrelated request for both unwanted context and unwanted advice. Record what the model actually saw before attributing a failure to retrieval. A single timeline cannot estimate accuracy across users.
