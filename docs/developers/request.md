# Follow a request

Use the Friday release goal to follow a request across the client, the gateway and the executor. The product owns the goal and its progress. A runtime driver owns the connection to the agent doing the work.

## Follow a remote request to the same Gateway

The SDK sends goals, conversations and attachments to the same Runtime over Direct or Hub. Both encrypted paths enter the restricted Gateway. The Runtime checks the device key, grant and account session. The Hub relays ciphertext.

Use `createDeviceClient(transport)` from a host-authorized client signed in with a registered or external account. With Direct HTTPS enabled, call `createPairing({ transport: 'direct-e2ee' })`. With Hub configured, call `createPairing({ transport: 'hub' })`. The original `createPairing()` keeps Direct TLS behavior. Each new invitation invalidates the previous one for that account.

After connecting over an encrypted route, call `session()` for the Runtime, account and available encrypted routes. Store profiles by Runtime and account. Keep verifying the same host key across routes. Revoking the device ends access through both.

## Manage a Gemini API key on the Runtime host

These key management endpoints are available in development builds from `main`. The v1.2.0 release uses the existing Antigravity CLI sign-in and does not include Gemini CLI.

For `antigravity` and `gemini`, the Client SDK reads settings with `GET /v1/harness-installations/{kind}/setup` and saves or clears a key with `POST /v1/harness-installations/{kind}/configure`. Both requests require host management access. On a desktop that owns the Runtime, the bridge verifies the signed-in account before using the device credential. OpenCode and OpenClaw `/connect` requests keep the account credential.

If `savedCredentialUnreadable` is true, the CLI can use its native sign-in. Ask the administrator to reset the saved key with `{ "clear": true }` before replacing it.

## Send images with a chat message

The Gateway resolves uploaded attachment IDs on the Runtime host. The conversation queue selects attachments from the current user message and any held user messages being sent for the first time. Restoring history, quoting a message or recovering a missing reply keeps the text without reopening earlier attachments. For example, after a restart you can ask about a previous answer even if an old screenshot was deleted. Attach the image again if you want the model to inspect its pixels.

For runtimes that accept image blocks or image links, a turn can include up to eight distinct images of up to 20 MiB each. Inline images have a combined limit of 40 MiB before Base64 encoding. If preparation rejects a new image, correct the attachment and send again. When delivery is uncertain, retrying the same message ID checks the original execution without replaying it.

## Read a local image in an assistant reply

An assistant can place `![Diagram](<architecture diagram.png>)` between two paragraphs. The Runtime stores the original Markdown. Mobile and Web receive a reference such as `/v1/chat/conversations/c1/messages/m1/inline-images/0`. An inline illustration does not create an attachment or an artifact.

Desktop keeps the original Markdown. For an assistant image such as `![Diagram](file:///work/diagram.png)` or `![Diagram](/work/diagram.png)`, the Gateway includes the target and its original index in `inlineFileImages`. Desktop requests the image by conversation ID, message ID and index. For phone uploads and desktop attachments, including drafts, Desktop uses `/v1/chat/attachments/{attachmentId}/content`. A local attachment link and its matching ID render once. Both routes require authentication. The preview reuses the loaded image without opening a file path.

Use the Client SDK's `splitChatInlineImages` with the conversation and message IDs. For a visible image, pass its returned path and the authenticated binary transport to `readChatInlineImage`. The Gateway resolves the zero-based index from the original reply and checks the account, conversation and file location on each read. The client cannot supply a filesystem path. Supported images are PNG, JPEG, GIF and WebP up to 10 MiB. If the original file moves or disappears, the image may be unavailable when the conversation reopens.

For an inherited reply in a copied or forked side chat, use the new chat and message IDs. The Runtime resolves the image using the original reply’s workspace and native session. The branch does not duplicate the image file.

## Track a worker dispatched from Main Chat

Main Chat can call `sidechat_dispatch` with a task such as `{"harness":"codex","title":"Check the build","prompt":"Run the release checks."}`. The Runtime saves the title and queues the prompt before returning `conversationId`, `title`, `harness` and `status`. If the requested harness is missing, the first configured sidechat profile handles the task. Compare `requestedHarness` with `harness` to detect that fallback.

Find the same `conversationId` in `GET /v1/chat/sidechats`. The managed row has `sidechatOrigin: "hh"`, a `runtimeKind` and a display `sourceLabel`. Its status is `running` from queue acceptance through execution, `attention` for a pending approval, failure or unknown outcome, and `review` for 24 hours after success. Older successes, cancelled turns and idle drafts show `done`. Opening a returned thread clears its sidebar badge without changing the Runtime status.

The sidechat list excludes native Codex sessions outside hi harness. Opening the list does not scan the Codex history directory.

## Create and identify a goal

The client SDK’s `followGoal` sends `POST /v1/goals`. Send the user’s goal definition. The gateway binds the account and assistant from the authenticated request.

```json
{
  "title": "Friday release",
  "description": "Track the remaining release checks.",
  "rules": ["Keep the checksum task open until it has been verified."]
}
```

The response is a `Goal`. Retain its `goalId` for goal queries and its `revision` for guarded edits. `goalSessionId` identifies the goal’s execution context; `homeConversationId` identifies the home conversation. Let the service assign both.

## Verify a memory against captured events

For a routine question, stop when Memory answers it. To verify a generated memory, pass its evidence’s `eventRef` in `events_search` with `{"passages":{"query":"hold the transfer","refs":[{"eventId":"…","revision":"…"}]}}`. Use the exact values returned by Memory. Older evidence may have only an event ID. Read that event directly and treat the old quote as unverified.

A remembered plan can predate a correction. `eventCoverage: "unknown"` means Memory cannot rule out a newer event. For change-sensitive questions, missing or conflicting evidence, search the relevant source or a bounded time range, even if Memory returned nothing. For example, use `{"source":{"connectionId":"work"},"from":"2026-12-01T00:00:00Z","passages":{"query":"payment on hold"}}`. This includes waiting events. Never combine source filters with exact references.

For later changes, use one versioned reference from `memory_search_local` (`eventRefs` in a human chat or `evidence[].eventRef` in a Goal). Call `events_search` with `{"passages":{"query":"payment plan","since":{"eventId":"…","revision":"…"}}}`. Omit other filters. The service derives the account connection, app, conversation and inclusive start time from the original. Without a conversation it requires a matching work item ID. A stale or unavailable reference never starts a broader search. To explicitly filter by conversation, supply `source.conversationId` with `app` and `connectionId`. Pass numeric IDs as strings. For example, `"42"` matches both `42` and `"42"` while `"042"` identifies a different conversation.

Each page prioritizes a relevant or recent body excerpt per later event with a matching item, reply or thread, then unverified leads and other ranked matches. Check `relation`, `senderId` when available, and the original before acting. A shared thread does not establish authority. A lead marked `unverified` may concern another task. Equal timestamps cannot establish order. Missing or delayed messages may fall outside the time window. Follow `nextCursor` even on an empty page. For `more_matches`, retry the same page with a higher limit.

Repeated sentences share a quote at their last position. `starts` lists up to eight recent offsets. For `coverage.truncated`, reopen each event with the returned field, revision and offset. If local embedding times out, keyword matches and recent leads remain available.

Each call looks at up to eight events. Follow `nextCursor` for another page. The default is three ranked passages. For `since`, the default can include up to eight distinct changes when the selected excerpts fit in 768 UTF-16 units. An explicit limit takes precedence. Ranking is skipped only when every message is short (at most 256 units) and all fit. When space is tight, prioritize the latest linked change and the most relevant unverified lead within their respective groups. When multiple events match the keywords, a semantic-only match can also get a slot. Check timestamps for chronology because relevance can affect order. Reopen the body for `excerpt_only`. Set `limit` up to eight. Search targets `body` by default. Set `passages.field` to `context` only for preceding background. To reopen a quote, pass its `eventId` and a `page` containing its `revision`, `field` and `offset` equal to `start`. Offsets are UTF-16 units in that field with an exclusive end. A changed revision invalidates the quote.

`coverage.partial` flags more matches, more events, a budget limit, unavailable sources or degraded semantic search. Only a configured local embedding model adds semantic ranking. Keyword search and direct paging work without it. Ranking cannot prove absence. For exhaustive checks read the original pages through `next: null`. Collection coverage outside the host remains unknown.

## Know which record to read

| Record   | Fields that identify it                                               | What a client can conclude                                                             |
| -------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Goal     | `goalId`, `goalSessionId`, `state`, `revision`                        | An active goal can receive follow-up. An individual run can still be idle.             |
| Task     | `taskId`, `goalId` or `conversationId`, `worker`, `state`, `revision` | Exactly one owner is set. `worker` identifies who has primary responsibility.          |
| Progress | `progressId`, `subject`, `summary`, `content`, `recordedAt`, `actor`  | A published, append-only update. Publishing it leaves the task and goal states intact. |

## Trace the read back to the UI

1. Read open work through `GET /v1/goals/{goalId}/tasks`. Use each task’s own revision when editing it.
2. The goal conversation can ask its executor to read those tasks and publish progress. A normal chat reply and a saved progress record are distinct results.
3. Read `GET /v1/goals/{goalId}/progress` and match `subject.id` to the goal. The Updates view projects those records into display entries, including the goal title when available.

For an executable example of the last two steps, see `tests/goals/goal-execution-progress.e2e.test.mjs`. It uses a controlled model response. The record definitions are in `packages/contracts/src/goal.ts` and `task.ts`; the client calls are in `packages/client-sdk/src/chat.ts`.

### Read progress by scope

- Use `GET /v1/goals/{goalId}/progress?scope=goal_only&limit=20` for overall updates. Only display the page as goal-wide when `scopeApplied` is `goal_only`. Older runtimes can ignore the filter. Omitting the scope returns mixed history. If `hasLegacy` is true, request `scope=legacy_only` separately for the read-only archive.
- Use `GET /v1/tasks/{taskId}/progress?goalId={goalId}&limit=20` for a single task. Keep filters fixed and return the opaque `nextCursor` unchanged as `cursor`. Sort formal updates by descending recording time, then by descending sequence for ties.
- For the global feed, start with `GET /v1/goal-updates/v2/feed?tz=Asia%2FShanghai&days=2&limit=30`. Use `afterSeq` with the last processed `latestSeq` for new writes, including backdated entries. Deliver each successful batch to open timelines even if a later request fails. History pagination must not move this watermark.

### Publish and open an update

A Goal agent calls `goals_publish_progress` with its `goalId` and a standalone `summary`. Pass `kind` (`update`, `insight` or `risk`) and one matching `emoji`. Supply `taskId` only for a specific task in this goal. Keep optional Markdown `content` within 800 UTF-16 code units. Attach longer material as Markdown or static HTML. Old entries remain readable.

```json
{
  "goalId": "example-goal",
  "kind": "update",
  "emoji": "📊",
  "summary": "The weekly usage report is ready.",
  "attachments": [{ "path": "reports/weekly.md", "title": "Weekly usage" }]
}
```

Use authorized workspace files. References depend on the original files remaining available. Read details from `GET /v1/goal-updates/v2/items/{progressId}` and use the returned attachment reference for `GET /v1/goal-updates/v2/items/{progressId}/attachments/{ref}/preview`. The daily count in the receipt is informational. A routine check with no useful change does not require a publication.

## Switch a sidechat Runtime

For an idle sidechat, choose a profile from `ChatSnapshot.sidechatRuntimeIds` and send `POST /v1/chat/conversations/{conversationId}/runtime` with a body such as `{"profileId":"pi","model":{"id":"example"}}`. If the list is absent, keep the current profile. A pending turn blocks a switch.

The thread and its saved messages stay together. When the latest native session belongs to another profile or driver, the next turn starts a fresh session with up to 36,000 characters of recent saved chat. For longer histories, the Runtime also supplies a read-only snapshot under its data directory, limited to the latest 1,000,000 characters. Returning to a previously used profile after a turn elsewhere starts another fresh session.

Native copy and fork actions are unavailable when the saved thread spans multiple Runtimes. A single native session cannot verify the full timeline.
