<p align="right"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/brand-dark.png">
    <img src="docs/assets/readme/brand-light.png" width="326" alt="hi harness">
  </picture>
</p>

<p align="center"><strong>Turn Codex, Pi, or OpenClaw into a personal agent that remembers the plan and follows up for you.</strong></p>

<p align="center">Open Source · Bring Your Own Harness · Proactive AI</p>

<p align="center">
  <a href="#getting-started"><img src="docs/assets/readme/links/start.png" alt="Quick start" width="114" height="28"></a>&nbsp;
  <a href="https://hi-harness.xiaohongshu.com/?page=docs%2Findex.html"><img src="docs/assets/readme/links/docs.png" alt="Documentation" width="60" height="28"></a>&nbsp;
  <a href="https://hi-harness.xiaohongshu.com/"><img src="docs/assets/readme/links/site.png" alt="Website" width="84" height="28"></a>
</p>

<p align="center">
  <a href="https://x.com/hi_harness"><img src="docs/assets/readme/links/x.png" alt="Follow hi harness on X" width="52" height="28"></a>&nbsp;
  <a href="https://www.youtube.com/channel/UCrzC-pmmJ6nQc5JlHmxUvPw"><img src="docs/assets/readme/links/youtube.png" alt="hi harness on YouTube" width="106" height="28"></a>&nbsp;
  <a href="https://www.reddit.com/user/hi_harness/"><img src="docs/assets/readme/links/reddit.png" alt="hi harness on Reddit" width="94" height="28"></a>&nbsp;
  <a href="mailto:hi.harness.official@gmail.com"><img src="docs/assets/readme/links/email.png" alt="Email hi harness" width="85" height="28"></a>
</p>

<p align="center"><img src="docs/assets/readme/hero-en.webp" width="900" alt="Codex, Pi, OpenClaw and OpenCode connect to hi harness. Four capabilities help your assistant work beyond a single conversation."></p>

<p align="center"><a href="https://hi-harness.xiaohongshu.com/?page=demo%2Findex.html">Try the interactive demo →</a></p>

## Why hi harness?

Your Harness can do the work. Between conversations, you still have to notice what changed and ask it to pick up where it left off.

Give hi harness a goal. It keeps the plan and decisions together, follows up on relevant changes, and reaches out when you need to weigh in.

## Built to work beyond the conversation

<p align="center"><img src="docs/assets/readme/capabilities-en.gif" width="840" alt="Your assistant acts on new information, follows goals between conversations, carries context forward, and notifies you when it matters."></p>

<p align="center">Proactive action · Continuous follow-up · Persistent memory · Selective notifications</p>

## Meet your personal assistant

From your desktop, open a goal to see what moved forward and what needs a decision.

<p align="center"><a href="https://github.com/user-attachments/assets/757df03d-48fa-49c3-8b6f-0ae78d23bb04"><img src="docs/assets/readme/film-cover-en.webp" width="760" alt="Play the hi harness product film (1 min 36 sec)"></a></p>

<details>
<summary>Play the hi harness product film (1 min 36 sec)</summary>

https://github.com/user-attachments/assets/757df03d-48fa-49c3-8b6f-0ae78d23bb04

</details>

[Explore the interactive demo →](https://hi-harness.xiaohongshu.com/?page=demo%2Findex.html)

## Open by design

- **Keep your Harness.** Use Codex, Pi, OpenClaw, or OpenCode with its own tools and permissions.
- **Connect your apps.** Choose the sources your assistant can follow, including Feishu documents.
- **Choose where it runs.** Keep the desktop app and service on your Mac, or host the service separately.
- **Extend it.** Add tools and channels with plugins, or connect another Harness through the adapter.

## Getting Started

### 1. Install hi harness

| Platform                                                                                                          | How to get started                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| <img src="docs/assets/readme/links/apple.svg" width="16" height="16" alt=""> **macOS** · Apple silicon, macOS 14+ | Have a release DMG? Follow the [installation guide](docs/guides/install.md). To try the app from a checkout, use [Run from source](#run-from-source).                                                                                                                                |
| <img src="docs/assets/readme/links/windows11.svg" width="16" height="16" alt=""> **Windows** · x64                | With Node.js 22.19+, pnpm 10.32.1, and the .NET 10 SDK installed, run `pnpm install --frozen-lockfile`, then `pnpm build:desktop`. Connect the portable client to a running service. [Windows build instructions](docs/developers/source-dev.md#build-the-standalone-desktop-client) |

[GitHub Releases](https://github.com/hi-harness/hi-harness/releases) is the place to check for packaged downloads. No installer has been published there yet.

### 2. Connect your Harness

Open the runtime settings. Choose your signed-in Codex installation, a compatible Pi CLI with a model provider, an OpenClaw Gateway, or an OpenCode service. Select a model and send a message in the main chat to verify the connection. [Harness and model setup](docs/guides/runtime-model.md)

### 3. Give it a goal

Tell the assistant what you want to keep working on and when to check back. Open **Goals** to see the conversation, outstanding tasks, and progress in one place. For scheduled follow-ups, keep the Runtime Service running. [Walk through your first goal](docs/guides/first-goal.md)

### Run from source

For desktop development on macOS, install Xcode Command Line Tools, Node.js 22.19 or later, and pnpm 10.32.1. From the root of your checkout, run

```sh
pnpm install --frozen-lockfile
pnpm dev
```

This starts the local development service and opens the desktop app. For service-only development, use `pnpm runtime:dev`.

### Self-hosting

The desktop client can connect to a Runtime Service on another machine. From the repository root, build a distributable bundle for the target operating system and architecture.

```sh
pnpm install --frozen-lockfile
pnpm build:runtime ./runtime-bundle
```

Copy the whole bundle to the host, preserving symbolic links. Set up the service configuration, account credentials, and Harness on that host. From the deployed bundle, start `./hh-runtime` on macOS or `.\hh-runtime.cmd` on Windows, then connect the desktop client. [Deployment guide](docs/developers/source-dev.md#build-and-start-the-runtime-service) · [Service configuration](docs/reference/config.md)

## Documentation

| Guide                                                                     | What you’ll find                                                                                         |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [User guides](https://hi-harness.xiaohongshu.com/?page=docs%2Findex.html) | Set up the desktop app, track goals, schedule follow-ups, and find saved memories.                       |
| [App connections](docs/guides/sources.md)                                 | Authorize a source, follow a document, and see whether a change triggers work on a goal.                 |
| [Harness Adapter](docs/developers/adapter.md)                             | Connect a Harness and understand session identity, capability discovery, and run results.                |
| [Plugin development](docs/developers/plugin.md)                           | Build an extension or message source using the plugin manifest and host permissions.                     |
| [Architecture walkthrough](docs/developers/request.md)                    | Trace a goal from a client request through the gateway to its conversation, tasks, and progress records. |
| [SDK and protocols](docs/reference/sdk.md)                                | Find the client, plugin, and Harness contracts for your integration.                                     |
| [Build and deployment](docs/developers/source-dev.md)                     | Build the desktop client and Runtime Service independently and run them on separate machines.            |

## Community & Contributing

A new Harness driver brings another agent into hi harness. A connector lets an assistant follow a new source. Both are welcome, along with product improvements, bug fixes, clearer guides, and feedback from using the app.

- [Report a bug](https://github.com/hi-harness/hi-harness/issues/new?title=Bug%3A%20) with your platform, Harness, and the smallest set of steps that reproduces it.
- [Request a feature or integration](https://github.com/hi-harness/hi-harness/issues/new?title=Feature%20request%3A%20) and describe what you’d like your assistant to do.
- [Read the contribution guide](docs/developers/contribute.md) to find the module that owns your change and the checks to run before review.

<p>
  <a href="https://x.com/hi_harness"><img src="docs/assets/readme/links/x.png" alt="Follow hi harness on X" width="52" height="28"></a>&nbsp;
  <a href="https://www.youtube.com/channel/UCrzC-pmmJ6nQc5JlHmxUvPw"><img src="docs/assets/readme/links/youtube.png" alt="hi harness on YouTube" width="106" height="28"></a>&nbsp;
  <a href="https://www.reddit.com/user/hi_harness/"><img src="docs/assets/readme/links/reddit.png" alt="hi harness on Reddit" width="94" height="28"></a>&nbsp;
  <a href="mailto:hi.harness.official@gmail.com"><img src="docs/assets/readme/links/email.png" alt="Email hi harness" width="85" height="28"></a>
</p>

## Acknowledgements

Thanks to [Codex](https://github.com/openai/codex), [Pi](https://github.com/earendil-works/pi), [OpenClaw](https://github.com/openclaw/openclaw), and [OpenCode](https://github.com/anomalyco/opencode) for open-sourcing their Harnesses.

Thanks to [Composio](https://composio.dev) for event integration.

<!-- Enable after the public contributor and star endpoints return project data.

## Contributors

Code, documentation, and integration contributions are credited in the [GitHub contributors graph](https://github.com/hi-harness/hi-harness/graphs/contributors).

<a href="https://github.com/hi-harness/hi-harness/graphs/contributors"><img src="https://contrib.rocks/image?repo=hi-harness%2Fhi-harness" alt="View contributors on GitHub"></a>

## Star History

[See who has starred hi harness on GitHub](https://github.com/hi-harness/hi-harness/stargazers). The chart tracks stars over time.

<a href="https://www.star-history.com/hi-harness/hi-harness"><picture>

  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=hi-harness/hi-harness&amp;type=date&amp;legend=top-left&amp;theme=dark">
  <img src="https://api.star-history.com/chart?repos=hi-harness/hi-harness&amp;type=date&amp;legend=top-left" alt="hi harness Star History">
</picture></a>

-->

## License

hi harness is licensed under the [Apache License, Version 2.0](https://github.com/hi-harness/hi-harness/blob/main/LICENSE). You may use, modify, and redistribute it under the terms in the repository’s LICENSE file.
