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

## Check a sidechat input after a timeout

When a sidechat times out preparing a user message before dispatch, the Runtime keeps the original turn at the front of the queue. It rechecks authorization and retries preparation once. A slow retry waits for completion, cancellation or service restart. For example, “Continue” queues behind the original question. When the snapshot includes `retryingPreparationTurnId`, show progress and use `cancelTurn(conversationId, retryingPreparationTurnId)` to stop only that turn. Do not resend the question.

Earlier versions could close a turn before dispatch. Only those failed inputs show `preparationTimedOut: true` on the message. They require manual resubmission if still needed. Neither flag authorizes replay when delivery is uncertain.

## Send several quotes in one request

In Desktop, select text and choose **Add to conversation**, or use the reply arrow for a whole message. Each selection is added in order. Select a marker to comment, or open the quote count in the composer to review, edit, or remove individual entries. With a valid quote, both the message and comments are optional. For a message with an empty body, Desktop copies `(No message body)` and shows the same placeholder when you quote the whole message again. The model still receives the original quoted material. After sending, open the count to read the snapshots and choose one to return to its source.

While a task is running, you can quote a published progress update (`speak`) in full or in part and select **Add instructions**. For a reply that is still streaming, wait until it finishes before quoting it.

If the input is too long, shorten the retained draft. If delivery is uncertain, let the chat synchronize before sending again.

Pass an ordered array as the sixth argument to `chat.send` or the fifth argument to `chat.steer`. For example, to comment on only the second excerpt from the same reply:

```ts
const quotes = [
  { mode: 'selection' as const, messageId, text: 'Keep for seven days' },
  {
    mode: 'selection' as const,
    messageId,
    text: 'Back up daily',
    comment: 'Could we do this weekly?',
  },
];
await chat.send(conversationId, '', clientMessageId, undefined, undefined, quotes);
```

The paired Web client shows each quote with its comment, in the order sent. In this example the message body is empty, so you see both excerpts with “Could we do this weekly?” under the second.

A whole message needs only `mode: 'message'` and its `messageId`. The server checks the source in this conversation, fills in whole messages, and keeps repeated selections in order.

In a side chat, **Copy current chat** and **Fork from here** preserve quotes and comments in the copied messages. For example, the message above keeps both excerpts in order and the comment on the second, even with an empty body. If the new chat includes the source, selecting a quote takes you to that copy of the source.

For a single quote, `send` and `steer` also accept a `MessageQuoteInput` object. The SDK treats it as a one-element array.

```ts
await chat.send(conversationId, 'Explain this reply', clientMessageId, undefined, undefined, {
  mode: 'message',
  messageId,
});
```

The SDK checks `GET /v1/status` before each quoted message so it can detect Runtime upgrades and rollbacks. Concurrent sends on the same chat client share an in-flight check. If `capabilities.messageQuotes` is `true`, the SDK sends `quotes` to `POST /v1/chat/conversations/:id/messages` or `POST /v1/chat/conversations/:id/steer`. Messages without quotes skip the status check.

If the flag is absent or false, the SDK sends only the first quote as `quote` and omits its `comment` field. It uses the visible message, then the first quote’s comment if the message is blank, then the English default `Please analyze this quote.`. To use a localized message, pass `{ legacyQuotePrompt: () => '请分析这段引用内容。' }` to `createChatClient` as its second argument. If the status request fails, the SDK leaves the message unsent. A request can contain either `quote` or `quotes`, never both.

Desktop clears the composer when sending begins. If the status check fails before submission, Desktop restores the full draft, including comments and session references, unless you have started another draft. Once the message POST begins, Desktop leaves the draft cleared even if delivery is uncertain. After a legacy runtime confirms delivery, Desktop shows a notice if it supplied a message or omitted content.

The 32,000 UTF-16 code unit limit applies to the compiled message, including metadata, JSON escaping, template and attachment lines. If a quote is invalid or the compiled message exceeds the limit, the gateway returns HTTP 400 with `{"error":"invalid_request"}`. No part of the group is saved. A lightweight receipt still returns only `messageId` and optional `steering`. If the response is lost, check the snapshot by `clientMessageId` before taking any further action. Read each history row separately with `readMessageQuotes`; a nonempty list takes precedence over a legacy single quote.

For OpenCode ACP sessions that use the local transcript, a whole-session reference includes each quoted message’s visible body and ordered excerpts with their comments. This preserves questions written entirely in comments. Resumed sidechats show only the visible body, with `（无正文）` (“No message body”) for a blank body.

## Send images with a chat message

The Gateway resolves uploaded attachment IDs on the Runtime host. The conversation queue selects attachments from the current user message and any held user messages being sent for the first time. Restoring history, quoting a message or recovering a missing reply keeps the text without reopening earlier attachments. For example, after a restart you can ask about a previous answer even if an old screenshot was deleted. Attach the image again if you want the model to inspect its pixels.

For runtimes that accept image blocks or image links, a turn can include up to eight distinct images of up to 20 MiB each. Inline images have a combined limit of 40 MiB before Base64 encoding. If preparation rejects a new image, correct the attachment and send again. When delivery is uncertain, retrying the same message ID checks the original execution without replaying it.

## Read a local image in an assistant reply

An assistant can place `![Diagram](<architecture diagram.png>)` between two paragraphs. The Runtime stores the original Markdown. Mobile and Web receive a reference such as `/v1/chat/conversations/c1/messages/m1/inline-images/0`. Desktop keeps its local image handling. An inline illustration does not create an attachment or an artifact.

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
