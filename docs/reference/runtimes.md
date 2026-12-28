# Runtime support

hi harness v1.3.0 includes eight harness drivers. OpenCode 1.x and 2.x share one driver. Choose any of the eight for Main Chat once you’ve set it up.

![hi bot and the harnesses you can use for Main Chat.](../assets/readme/hero-en.webp)

## Desktop choices

Open **Settings → Runtime** and choose a harness from **Main Chat runtime**. You can also open its details and click **Set as main**. For installation, sign-in, and model selection, see [Choose a runtime and model](../guides/runtime-model.md#pick-a-starting-point).

## Available actions

Driver selection makes a runtime available for configuration. Its live capabilities determine whether a particular session supports an action. Inspect them before relying on that action in an integration.

## Bundled drivers

| Driver                 | What you provide                                                                                               | Reference module                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Codex                  | A signed-in Codex CLI on the Runtime host. You can use an existing installation or install it from hi harness. | `packages/harness-driver-codex`       |
| Claude Code            | An active sign-in or API credentials. The host administrator can install the CLI from hi harness.              | `packages/harness-driver-claude-code` |
| OpenCode               | Local OpenCode 2.x over ACP, or OpenCode 1.x over HTTP.                                                        | `packages/harness-driver-opencode`    |
| OpenClaw               | A reachable Gateway and the agent/profile binding required by the integration.                                 | `packages/harness-driver-openclaw`    |
| Pi                     | A compatible Pi CLI on the service host and a reachable model.                                                 | `packages/harness-driver-pi`          |
| Google Antigravity CLI | `agy` with an existing CLI sign-in or a Gemini API key.                                                        | `packages/harness-driver-antigravity` |
| DeepSeek Harness       | The `dsh` CLI with a model provider and credentials configured.                                                | `packages/harness-driver-dsh`         |
| Gemini CLI             | `gemini` with an existing CLI sign-in or a Gemini API key.                                                     | `packages/harness-driver-gemini`      |

See the [v1.3.0 driver list](https://github.com/hi-harness/hi-harness/blob/v1.3.0/distributions/public/harness.build.json). For a custom build, check `distributions/public/harness.build.json` in your checkout.

## Xiaomi MiMo Code

In a build with the `mimo` driver, open **Settings → Runtime**. The Runtime host looks for `mimo` on its PATH and in `~/.mimocode/bin`. Use a trusted working directory. Host credentials are available only to the single owner of a private Runtime with harness management enabled. The CLI reads its own provider, credentials and default model. If sign-in is required, run `mimo auth login` on that host, or use the terminal command shown to the administrator for a managed installation. Recheck the runtime and send a test message to verify access. Listing models alone cannot verify inference.

Choose a model in a side chat to change that chat independently. MiMo keeps its native agent mode. Ask shows native permission requests sent by MiMo. Its own policy can allow network access such as `webfetch` silently. hi harness tools use separate approval rules. After changing providers in a terminal, recheck the Runtime and reopen the model picker. Stop cancels the turn. After a disconnect, inspect any effects before retrying an uncertain request. The driver reloads saved sessions without resending the old prompt.

If MiMo returns no reply and completes no tool calls, the chat reports a failed turn. This alone does not identify the cause. Check the provider settings and sign-in on the Runtime host. If needed, run `mimo auth login` there.

## Antigravity and Gemini CLI credentials

Antigravity and Gemini CLI can each use their own CLI sign-in or a Gemini API key.

In **Settings → Runtime**, an administrator can save a separate Gemini API key for each CLI. The Runtime checks the new key against the Gemini model catalog before replacing the previous key. If the check fails, the previous key stays in use. To verify a model response, send a message using that runtime.

Antigravity verifies keys in a temporary directory. Chats use the host’s permission rules and session history. Verifying or using a key leaves the host’s saved CLI sign-in method unchanged. Gemini CLI uses a separate settings and session directory while its key is active. For a custom catalog endpoint, set `GOOGLE_GEMINI_BASE_URL` for Antigravity or `GEMINI_API_BASE_URL` for Gemini CLI.

Saving, replacing, or clearing a key refreshes new connections for that CLI, including profiles with a custom executable path. Clearing the key restores the original CLI environment and leaves the other CLI unchanged. An existing CLI sign-in can work without a saved key. Settings shows an unverified sign-in when it cannot confirm that login.
