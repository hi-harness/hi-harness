# Antigravity Driver

Implements the `DriverPort` contract for Google Antigravity CLI (`agy`) using its Agent Client Protocol (`agy acp`) stdio JSON-RPC server and an authenticated loopback HTTP MCP bridge for SDK extension tools.

## Boundaries

- Depends only on `@hi-harness/harness-adapter` within the hi harness workspace.
- Configuration and plugin types are exported from `./contract`.
- Native capability declarations, model catalog discovery, streaming updates, mid-turn steering, permission requests, cancellation, and session resume map directly to `agy acp`.
- Prompt attachments support `resource_link` blocks and `image` blocks when the peer advertises `promptCapabilities.image`.
