# Main chat fresh-event lookup

This evaluation covers the live-model follow-up to [#295](https://github.com/hi-harness/hi-harness/pull/295) under [#228](https://github.com/hi-harness/hi-harness/issues/228). It exercises Main chat through the Runtime Service, HTTP Gateway, and the native Codex driver. It uses SQLite and a local webhook with invented release messages.

Each English or Chinese question has two inputs. Both include a newer message for a similarly named project. The present input also includes the requested project's release code. The absent input gives Main a chance to retrieve and reject the similar message, then answer `UNKNOWN`. The runner starts a new private Runtime, storage directory, and Codex workspace per trial. It checks that each webhook receipt is persisted and pending event evaluation before sending the question.

## Run locally

Install the repository's pinned Node and pnpm versions. Use a Codex CLI signed in with ChatGPT, and select a model available to that login. The Runtime uses its built-in isolated Codex login path. The CLI path can be set with `--codex` if the executable is outside your shell's PATH.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
node scripts/build/copy-assets.mjs
node --import ./scripts/dev/distribution.mjs tests/conversations/evals/main-fresh-event.mjs --model gpt-6.2-sol --repeats 3 --report fresh-event-results.json
```

Use `--case quartz-beacon-present` or another case ID for a single-case run. Choose a new report path for each run. Run the offline checks with `node --test tests/conversations/evals/main-fresh-event.unit.test.mjs`.

To verify the complete runner without a model account, replace `--model gpt-6.2-sol --repeats 3` with `--fixture`. This runs the native Codex driver against a scripted loopback model that checks the real search result and sends a reply. The report marks this as fixture mode.

## Read the report

A pass requires both the exact expected reply (ignoring case and surrounding whitespace) and a successful `events_search` whose result contains the expected event ID. The expected event is the requested project's confirmation in present trials and the similar project's message in absent trials. The report also counts correct answers separately, including an `UNKNOWN` with no observed search.

An unsupported code is a `GATE-...` value in an absent-case reply. The report counts replies that include the distractor code separately. Each trial includes the delivered reply, output receipts, search queries, and observed event IDs. The runner matches delivered messages by their conversation delivery receipt or by their Run ID. It follows any host-created reply reminder linked to the measured turn. A null list of search results means the trace did not include parseable results.

Runtime errors have their own count. Divide answer and error-type counts by completed trials and read the completed and scheduled totals together. The runner exits with status 2 for an execution error, 1 for a completed trial that fails the grade, and 0 when all scheduled trials pass.
