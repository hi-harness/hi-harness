# Build your first plugin

Start with the bundled debug tools extension. Its status endpoint lets you check the full path from registration to a running plugin without a model call or an external account.

## Three contracts to understand

| Contract     | What the plugin supplies                                                                            | What the host controls                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Manifest     | Stable `id`, `kind`, `version`, `contractVersion`, implementation level and requested capabilities. | Which plugin definitions are present in the distribution.                                                  |
| Registration | The definition and its factory, `create(context)`.                                                  | Grants, initial enablement and any writable storage collections. Declaring a capability does not grant it. |
| Runtime      | Registered handlers or tools. A plugin with background work supplies a lifecycle with `stop()`.     | The scoped context, cancellation and the lifetime of the instance.                                         |

## Verify the example

Run the local development service. In plugin settings, enable **Debug tools** for the assistant you are testing. From an authenticated client, read `GET /v1/plugins/debug-tools/http/status`. The SDK equivalent is `pluginRequest('debug-tools', 'GET', '/status')`.

An example response immediately after startup, using the default prompt prefix:

```json
{ "fixture": true, "promptPrefix": "[DEBUG PLUGIN]", "reads": 0, "writes": 0 }
```

The counters belong to this plugin instance. A changed counter is fine. For a first edit, add an example field to the response body, rebuild, reopen the service and read the same endpoint. Finding the field verifies that the host loaded your change.

## Add a message source

A channel plugin has a different boundary. It converts an upstream item into an `Event`, then uses the supplied channel context to publish it and save a checkpoint. Use a stable `request_id` for the same source item. An event receipt contains `eventId` and a status of `persisted` or `duplicate`. Advance the source checkpoint after durable acknowledgement. Preserve the source position if the result is unknown.

When the host supplies `loadCheckpointVersion`, pass the returned revision and the next checkpoint as the second argument to `publishBatch`. Use `null` for a missing checkpoint. The host commits events and the checkpoint together. Give the frozen batch a stable `batchId` and reuse the same events, checkpoint, and revision if acknowledgement is uncertain. A different batch using an older checkpoint revision reports a conflict. The original publish and checkpoint methods remain available for older hosts.

The Composio channel installs its CLI on first connection. It supports Windows x64, macOS arm64 and x64, and Linux arm64 and x64.

## Route scoped records

Distribution integrations using `StorageService` must pass the record domain as the last argument of the transaction methods, for example `tx.get('example.preferences', id, 'core')`. Within that domain, a collection name is an opaque string. Use `shared` with an account transaction and the other domains with an assistant transaction.

An explicit domain travels through the existing storage hooks. Collection grants and transaction scope still apply. Extension code using `context.storage` retains its private collection and host-chosen domain. The SQLite v2 agent directory uses a normal read and a revision-checked write so agent files can be provisioned before locking shared storage.

Channel checkpoint methods default to the `events` domain for acquisition cursors. Pass `core` for connector configuration and outbound receipts. Keep the same domain for reads and writes.

| Reference module                            | What to inspect                                                 |
| ------------------------------------------- | --------------------------------------------------------------- |
| `packages/contracts/src/plugin.ts`          | Manifest kinds and capability names.                            |
| `packages/plugin-sdk/src/api.ts`            | Factory, lifecycle, channel context and registration contracts. |
| `plugins/extensions/devtools/src/index.ts`  | A small HTTP extension and its returned status body.            |
| `plugins/channels/feishu/`                  | A channel with separate message and document collection.        |
| `distributions/public/plugin-packages.json` | Plugin selection and host grants in the public build.           |
