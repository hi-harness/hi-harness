# Gemini CLI Driver

Implements the `DriverPort` contract for Google Gemini CLI (`gemini`) using its Agent Client Protocol (`gemini --acp`) stdio JSON-RPC server and an authenticated loopback HTTP MCP bridge for SDK extension tools.

## Boundaries

- Depends only on `@hi-harness/harness-adapter` within the hi harness workspace.
- Configuration and plugin types are exported from `./contract`.
- Preserves Gemini CLI's native authentication (Google OAuth login, `GEMINI_API_KEY`, Vertex AI) and maps capability declarations, model selection, streaming updates, permission requests, cancellation, and session resume/load to `gemini --acp`.
