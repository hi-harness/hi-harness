# Configuration and data

Use the setting owned by the component you want to change. For example, changing a chat model and enabling event decisions affect different operations.

| Setting                        | Where to look                                             | What it affects                                                                                                       |
| ------------------------------ | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Conversation runtime and model | Desktop runtime and model settings                        | The selected execution environment and provider. Check the choice in the conversation you intend to use.              |
| Source authorization           | Connector settings for the assistant and provider account | Which external information the source can collect. The upstream account and granted scopes still apply.               |
| Event decisions                | Desktop decision settings                                 | Whether incoming events can be evaluated for proactive delivery. Public defaults start with this disabled.            |
| Service state                  | `storage.dataRoot` in `hh.json`                           | Base directory for managed service state. Keep test state separate from your personal installation.                   |
| Runtime profiles               | `runtimeConfigPath` in service configuration              | Runtime connection profiles. Relative file paths resolve using the owning configuration’s path rules.                 |
| Public distribution            | `distributions/public/config/` and `plugin-packages.json` | Default sources, release settings and installed plugins. A selected source can still require setup and authorization. |

## Trace a setting to its owner

For file path resolution and supported overrides, inspect `apps/runtime-service/src/config-paths.js`. For public build defaults, start with `distributions/public/distribution.json`. Model and source credentials belong to the corresponding settings flow. Avoid copying credentials into exported configuration examples or bug reports.

## Runtime installation administrators

In a standalone Runtime, set `manageHarnesses` on a provisioned credential in `hh.json` or `HH_ACCOUNTS_JSON` to allow downloads, Codex updates, executable selection and access to machine-specific Codex login status. For example, configure the following entry in `accounts`, replacing the token with a private random value.

```json
{
  "tenantId": "team",
  "accountId": "operator",
  "token": "<private random token>",
  "manageHarnesses": true
}
```

Existing provisioned credentials without this setting retain account access and have no installation privileges. Authenticated accounts can check which tools are available and connect an installed OpenCode or OpenClaw to their own Agent. Ordinary external endpoint profiles continue to use their configured endpoint. The installed Desktop uses its existing private device credential for machine operations on its owned local Runtime, including after signing in with SSO. A client connected to a separate Runtime uses the permissions of its account on that Runtime.
