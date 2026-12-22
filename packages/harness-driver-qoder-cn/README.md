# Qoder CN Driver

Implements the `DriverPort` contract for Qoder CLI CN (`qodercn`) using its Agent Client Protocol (`qodercn --acp`) stdio JSON-RPC server and an authenticated loopback HTTP MCP bridge for SDK extension tools.

## Boundaries

- Depends only on `@hi-harness/harness-adapter` within the hi harness workspace.
- Configuration and plugin types are exported from `./contract`.
- Preserves Qoder CLI CN's native login and `QODERCN_PERSONAL_ACCESS_TOKEN` / `QODERCN_SERVICE_ACCOUNT_KEY` authentication and maps capability declarations, model and reasoning-effort selection, streaming updates, permission requests, cancellation, and session resume/load to `qodercn --acp`.
