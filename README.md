**English** · [简体中文](README.zh-CN.md)

![hi harness — Your agent, already on it. The desktop companion has a red light on its head.](docs/assets/readme/hi-harness.png)

Turn Codex, Pi, or OpenClaw into a personal agent that remembers the plan and follows up for you.

[Quick start](#quick-start) · [How it works](#how-it-works) · [Harness Adapter](docs/developers/adapter.md) · [Documentation](docs/README.md) · [Website](https://hi-harness.com/)

[![Friday release walkthrough. A goal keeps the installer checksum task open and publishes an update showing what still needs verification.](docs/assets/readme/friday-release.gif)](docs/guides/first-goal.md)

[Follow the illustrated walkthrough](docs/guides/first-goal.md) · [Read it in Chinese](docs/zh/guides/first-goal.md)

## What you can do

- **Keep a goal going across conversations.** Give Friday’s release its own goal. When you come back, open it to find the tasks still in progress, earlier decisions and the latest published update. [Goals and tasks](docs/guides/goals.md)
- **Ask for a check-in.** Tell the assistant when to revisit the release and what you want to know. A scheduled check can review the open tasks and publish what still blocks the release. Keep the local service running for the check. [Schedules](docs/guides/schedules.md)
- **Follow a document as it changes.** Connect a Feishu document you want to track. Once you enable event decisions, a relevant edit can bring the assistant back to the goal. [Message sources](docs/guides/sources.md)
- **Keep your preferences and review decisions.** The memory library lets you inspect a preference such as “list remaining checks first.” When a task needs your decision, read the proposal, confirm it or ask for a change. [Memory](docs/guides/memory.md) · [Approvals](docs/guides/approvals.md)

## Quick start

1. **Open hi harness on your Mac.** From a checkout, [start the desktop app](#development). If you have a release DMG and its checksum, follow [Install on macOS](docs/guides/install.md) for Apple silicon and macOS 14 or later.
2. **Connect your runtime and model.** Choose your existing Codex setup or use the bundled Pi runtime with a model service you can reach. The public build also supports OpenClaw and OpenCode. [Runtime setup](docs/guides/runtime-model.md)
3. **Give the assistant a goal.** Try this in the main chat:

   > Help me track Friday’s release. Create a goal called Friday release and add one task: verify the installer checksum.

Open **Goals → Friday release** to find the task. In the goal conversation, ask the assistant to publish what remains. The result appears in **Tasks → Updates** and links back to the goal.

## How it works

A goal has its own conversation, tasks and progress history. Your next message, a scheduled check-in or a relevant source event can bring work back to that conversation. The selected runtime executes the agent’s turn. A published update stays with the goal, so you can see both the finding and the work it refers to.

```mermaid
graph LR
    M[Your message] --> G[Goal conversation]
    S[Scheduled check-in] --> G
    D[Source event] --> E[Event decision]
    E --> G
    G --> A[Harness Adapter]
    A --> R[Selected runtime]
```

| If you are building…                 | Start here                                                                                                                                                                                |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A client for goals and tasks         | [Follow a request](docs/developers/request.md) for the goal, task and progress records. [SDKs and protocols](docs/reference/sdk.md) lists the HTTP operations.                            |
| A message source or extension        | [Build your first plugin](docs/developers/plugin.md) for manifests, host permissions and the bundled debug extension.                                                                     |
| An integration with an agent runtime | [Use the Harness Adapter](docs/developers/adapter.md) for driver selection, sessions and run results. The [adapter examples](packages/harness-adapter/examples/) show how callers use it. |

## Supported runtimes

| Runtime  | What you connect                                                     |
| -------- | -------------------------------------------------------------------- |
| Codex    | A local Codex installation signed in to the account you want to use. |
| Pi       | A model service for the runtime bundled with the desktop app.        |
| OpenClaw | A reachable gateway and the agent bound to your runtime profile.     |
| OpenCode | An OpenCode runtime and its connection settings.                     |

[Runtime support](docs/reference/runtimes.md) · [Configuration and data](docs/reference/config.md)

## Development

On macOS, install the Xcode Command Line Tools, Node.js 22.19 or later and pnpm 10.32.1. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

This starts the local service and opens the desktop app. For service-only development, run `pnpm runtime:dev`. [Run from source](docs/developers/source-dev.md)

<details>
<summary>Build a macOS disk image</summary>

On an Apple silicon Mac, use the official standalone Node.js 22.x distribution (22.22.3 or later), Xcode Command Line Tools and Swift 6.2 or later on your path. Run `pnpm package:mac:unsigned` to write the DMG and checksum to `.runtime/macos-dist/unsigned/`.

For distribution, configure a Developer ID signing identity, run `pnpm package:mac:signed` and notarize the result. The public build uses manual updates by default. [Release configuration](distributions/public/config/desktop-release.json)

</details>

## Contributing

A first contribution could add a field to the [example plugin](docs/developers/plugin.md), improve an [illustrated guide](docs/README.md) or extend a [runtime driver](docs/developers/adapter.md). Run `pnpm check` and the tests that cover your change. In the merge request, describe what a user can now do and how a reviewer can try it. [Contribution guide](docs/developers/contribute.md)

### Independent components

`pnpm build:desktop` produces `.runtime/products/hi harness Desktop.app`. Open the app and choose a private JSON connection file containing the service `url` and account `token`. To collect notifications, include the paired macOS channel’s `connectionId` and `deviceId`. The standalone macOS app runs without a local Node installation. On Windows x64, the same command builds a portable WPF Desktop in `.runtime/products/windows-desktop/`. Launch `HH.Desktop.Windows.exe`, choose the connection file, or pass `--connection <file>`. The Windows product includes Node for its private WebView transport and Pet renderer.

`pnpm build:runtime` produces `.runtime/products/runtime/`. Copy the whole directory, preserving symbolic links, to a machine with the same OS and architecture. The product includes Node.js, its selected Harness plugins, and the edition’s runtime resources. Launch `HH_CONFIG=/absolute/path/hh.json ./hh-runtime` from that directory. On Windows, set `HH_CONFIG` and run `hh-runtime.cmd`. Configure server-side Harness profiles and authentication for the deployment. For direct HTTPS, set `gateway.host` to the listen IP, `gateway.port` to the server port, `gateway.publicUrl` to the HTTPS origin, and `gateway.tls.certFile` and `gateway.tls.keyFile` to certificate and key paths. Provide explicit account credentials. The Desktop uses the operating system’s certificate trust.

The existing Mac packaging command builds both components, includes the local startup host and bundled Node, and produces the usual DMG and checksum.
