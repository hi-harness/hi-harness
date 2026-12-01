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
