# SDKs and protocols

Choose an interface by identifying who owns the data. A client reads product state through the gateway, a plugin receives scoped host capabilities, and an adapter caller manages runtime sessions.

## Gateway and client SDK

Authenticate HTTP requests with a bearer token. Use `X-Agent-Id` when selecting a specific assistant. Create a new client and discard the old sync cursor when changing identity. For a permission or authentication error, inspect the HTTP status and the SDK’s error code and request ID.

| Operation              | Request                                                                                         | Response shape                                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Current identity       | `GET /v1/me`                                                                                    | Tenant, account and principal identifiers.                                                                       |
| List goals             | `GET /v1/goals?limit=20`                                                                        | `items` of goal summaries and an optional opaque `nextCursor`.                                                   |
| Create ongoing goal    | `POST /v1/goals` with `title`, `description` and `rules`.                                       | Full `Goal`. See the [request example](../developers/request.md).                                                |
| Read tasks or progress | `GET /v1/goals/{goalId}/tasks` or `/v1/goals/{goalId}/progress`.                                | Page of tasks or progress records.                                                                               |
| Edit task              | `POST /v1/goals/{goalId}/tasks` with `action: "update"`, `taskId`, `patch`, `expectedRevision`. | Updated task, with any notification warnings. On conflict, read the current task before deciding what to change. |
| Call an enabled plugin | `GET` or `POST /v1/plugins/{id}/http/{route}`.                                                  | The registered handler’s JSON result, subject to host authorization.                                             |

For live updates, the WebSocket transport authenticates in its first frame. Save the cursor after an event has been applied. If a cursor expires, read a fresh snapshot before resuming. See `packages/client-sdk/src/client.ts`, `chat.ts` and `sync.ts`.

## Channel events

An `Event` describes a source fact. The host supplies identity and permissions. In this example, `body` contains the source’s new information and `client.detail` identifies the source document.

```json
{
  "request_id": "release-checklist:revision-2",
  "timestamp": "2026-12-04T15:00:00Z",
  "client": {
    "os": "macos",
    "app": "example-source",
    "detail": { "document": "release-checklist" }
  },
  "body": { "change": "Installer checksum verified." }
}
```

Optional `context` carries background for interpreting the change. The receipt returned by the channel context acknowledges durable receipt or duplication. It does not establish that an assistant acted. See `packages/contracts/src/event.ts` and `channel.ts`.

## Extensions and runtimes

Use the [plugin contract](../developers/plugin.md) for manifests, grants, handler routes and channel checkpoints. Use the [Harness Adapter](../developers/adapter.md) for driver selection, capability checks, sessions and run results. In a checkout, the package’s declared exports and the types they reference define each public entry point.
