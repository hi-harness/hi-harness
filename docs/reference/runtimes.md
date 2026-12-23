# Runtime support

hi harness 1.2.0 supports seven Harnesses. Once configured, any of them can power Main Chat.

![Codex, Claude Code, OpenCode, OpenClaw, Pi, Antigravity, and DeepSeek Harness.](../assets/readme/hero-en.webp)

## Desktop choices

Open **Settings → Runtime**, choose an available runtime and click **Set as runtime**. For first-time setup, [check the installation, sign-in and model](../guides/runtime-model.md#pick-a-starting-point).

## Available actions

Driver selection makes a runtime available for configuration. Its live capabilities determine whether a particular session supports an action. Inspect them before relying on that action in an integration.

## Bundled drivers

| Driver           | What you provide                                                               | Reference module                      |
| ---------------- | ------------------------------------------------------------------------------ | ------------------------------------- |
| Codex            | An existing Codex installation signed in to the intended account.              | `packages/harness-driver-codex`       |
| Claude Code      | The `claude` CLI with an active sign-in or API credentials.                    | `packages/harness-driver-claude-code` |
| OpenCode         | A compatible OpenCode 1.x CLI or a configured HTTP endpoint.                   | `packages/harness-driver-opencode`    |
| OpenClaw         | A reachable Gateway and the agent/profile binding required by the integration. | `packages/harness-driver-openclaw`    |
| Pi               | A compatible Pi CLI on the service host and a reachable model.                 | `packages/harness-driver-pi`          |
| Antigravity      | The Antigravity CLI (`agy`) and an authenticated CLI session.                  | `packages/harness-driver-antigravity` |
| DeepSeek Harness | The `dsh` CLI with a model provider and credentials configured.                | `packages/harness-driver-dsh`         |

See the [v1.2.0 driver list](https://github.com/hi-harness/hi-harness/blob/v1.2.0/distributions/public/harness.build.json). For a custom build, check `distributions/public/harness.build.json` in your checkout.

## Antigravity and Gemini CLI credentials

**Development builds** from `main` add the Gemini CLI driver (`packages/harness-driver-gemini`) and support separate saved keys for Antigravity and Gemini CLI. In v1.2.0, Antigravity uses the existing CLI sign-in.

In **Settings → Runtime**, an administrator can save a separate Gemini API key for each CLI. The Runtime checks the new key against the Gemini model catalog before replacing the previous key. If the check fails, the previous key stays in use. To verify a model response, send a message using that runtime.

Antigravity verifies keys in a temporary directory. Chats use the host’s permission rules and session history. Verifying or using a key leaves the host’s saved CLI sign-in method unchanged. Gemini CLI uses a separate settings and session directory while its key is active. For a custom catalog endpoint, set `GOOGLE_GEMINI_BASE_URL` for Antigravity or `GEMINI_API_BASE_URL` for Gemini CLI.

Saving, replacing, or clearing a key refreshes new connections for that CLI, including profiles with a custom executable path. Clearing the key restores the original CLI environment and leaves the other CLI unchanged. An existing CLI sign-in can work without a saved key. Settings shows an unverified sign-in when it cannot confirm that login.

## Kimi Code CLI

**Development builds** from `main` add the Kimi Code CLI driver (`packages/harness-driver-kimi`) over ACP v1 stdio JSON-RPC (`kimi acp`). It is not part of v1.2.0 and has not yet completed real paid-account verification for all acceptance rows.

- **External installation only**: Install Kimi Code CLI on the Runtime host using the [official getting started guide](https://moonshotai.github.io/kimi-code/en/guides/getting-started.html). There is no bundled copy or managed **Install** button.
- **Executable discovery**: By default, the Runtime Service looks for `kimi` on the service host’s `PATH`. If discovery fails, a model list request returns HTTP 503 with `harness_cli_missing`. An explicit profile `command` bypasses discovery. If that command does not exist, the request returns HTTP 503 with `unavailable`. The service verifies the ACP `initialize` handshake (`agentInfo.name === "Kimi Code CLI"`, protocol version `1`) without sending a prompt.
- **Sign-in and authorization**: Run `kimi login` on the Runtime host. Model discovery does not verify subscription or inference authorization; `AUTH_REQUIRED` (`-32000`) can occur during `session/new`, `session/resume`, `session/load`, or the first `session/prompt`, and maps to `model_authorization_failed` during prompt execution. Never share credential files or paste API keys into hi harness for Kimi.
- **Models and thinking**: Models and per-model `thought_level` options (for example `low`/`high`/`max` or `on`/`off`) are discovered dynamically. Model selection is applied before thinking level and confirmed from the returned `configOptions`.
- **Attachments, approvals, and cancellation**: Image blocks are gated on `agentCapabilities.promptCapabilities.image`; text attachments use `resource_link`. Tool approvals default to `ask` with one-time decisions (`allow_once` / `reject_once`). Cancellation stops active turns without leaving the session unusable. `session/fork` is not currently enabled.
- **Recovery scope and limitations**: Only Kimi **Main Chat** sessions opt in to `resumeMainNativeSession` across clean Runtime restarts, using SHA-256 digests of scope, configuration (including effective `cwd`), and continuation identity; internal recovery metadata is stripped from public `ChatSnapshot.sessions`. Failed, cancelled, `unknown_outcome`, and mid-flight crashed turns block reuse, and uncertain prompts are never auto-redispatched. Only positively identified missing-session errors from `session/resume` or `session/load` (`-32002`, or `-32602` with an explicit missing-session message) fall back to a single fresh session with reconstructed context; generic `-32602`, `-32000`, and transport disconnects fail closed. Existing Side Chat recovery remains unchanged.
