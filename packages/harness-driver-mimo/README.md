# Xiaomi MiMo Code driver

The Runtime launches `mimo acp` in a trusted workspace. Install [MiMo Code](https://github.com/XiaomiMiMo/MiMo-Code) on the service host. Keep provider settings in the CLI and run `mimo auth login` in a terminal if necessary.

`MiMoDriver` uses the shared ACP session driver for prompts, attachments, model changes, approvals, cancellation and the authenticated HTTP MCP bridge. The CLI's modes choose an agent, so the driver leaves them unchanged. Prefer `session/load` to restore the model attached to the last user message. A lost connection reports an unknown outcome and never replays work.

From the workspace root, build the adapter with `pnpm --filter @hi-harness/harness-adapter build` and run `node --test packages/harness-driver-mimo/tests/driver.integration.test.mjs`. These tests use a local ACP peer without a model account.
