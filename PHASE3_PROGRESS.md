# Phase 3 progress

Started 2026-12-13 on `codex/phase3`. The branch starts at PR #323
`c0e6246398d1f125c3998eae2212f5031e223eae`, based on #309
`96bafd2b2a0e83f8b658b62f3fbbbbba9e78e569`. Upstream main at start was
`1c1fc0278a7d7e4975134ded93ac802f28a98935`. Keep the original branches untouched.

## Invariants

- Runtime Account, Device Grant and Auth Session own access. No second authorization list or recoverable server copy of a bearer.
- One restricted remote Gateway for TLS, encrypted Direct and Hub. No Desktop file or host credential for business requests.
- One device key binding per authorized device, one Runtime identity across routes. Keep existing Phase 1 TLS clients working.
- One relay implementation. It carries ciphertext and owns no business state.
- Keep business calls in the Client SDK. Separate accounts even on the same Runtime.

## Stage 1 · architecture review gate

- [x] Pin source and attach isolated worktree.
- [x] Bind encrypted clients to Identity and exercise revocation and restart.
- [x] Share the restricted Gateway, Runtime-owned Direct and outbound Hub in headless mode.
- [x] Consolidate the relay and verify the standalone entry point.
- [ ] Use Runtime + account profiles with multiple routes. Check native and browser crypto feasibility.
- [ ] Record verification and remaining risks, then pause for joint architecture review.

## Stage 2 · after review

Finish Mobile and Web products on the shared SDK, Desktop and CLI controls, switching and recovery,
cross-device workflows, operations, installation artifacts and real network verification.
Open an independent draft PR. Do not merge.

## Log

- 2026-12-13 · Checked GitHub pull refs and merge base. No upstream edits.
- Identity now issues a key-bound Auth Session for an encrypted pairing. A single Identity
  code is scoped to the issuing host and cannot be exchanged for a TLS bearer. The encrypted
  key metadata keeps a public session identifier. Random Gateway handles live in memory only.
- Verification on the isolated checkout passed 4 Identity, 2 Hub Runtime, 4 connector and
  8 Direct tests. The first Direct invocation lacked the distribution catalog. Re-running with
  `node --import ./scripts/dev/distribution.mjs --test` passed all 8. Hub Runtime tests
  use debug execution. No real Harness or Internet result is implied.
- The independent `hub/service` process is now the sole relay, including admin and analytics.
  All transport tests use its actual server. The Runtime and legacy connector share the header-based
  host handshake. URL credentials are rejected. Node-side `ws` was already pinned in the workspace.
- Passed 40 transport, relay, Runtime and connector tests, plus standalone CLI process startup,
  health, admin versus host role isolation and SIGTERM shutdown on loopback. Workspace boundaries passed.
- Built-in Direct E2EE lives on the existing HTTPS listener. The outbound Hub and Direct
  share a Runtime-owned secure host, restricted Gateway, key identity and grants. The host-only
  SDK pairing command accepts `transport: 'direct-e2ee'`. Authenticated session responses
  supply Runtime identity and available encrypted routes. Legacy plugins are not required.
- Fresh isolated Runtime test passed Hub-only startup, Direct access with the same grant,
  pairing on Direct and reconnecting on Hub, simultaneous HTTP and WSS, revocation across
  routes, and turning off Direct while Hub remains usable. 22 related tests passed. These
  tests used loopback, local certificates and temporary accounts.
- Mobile profiles now derive their primary key from the authenticated Runtime and account.
  Public routes and the grant ID are distinct from the device key ID. The transport selects
  alternatives during handshake only. No ambiguous write or one-use pairing is resent.
- Initial Android run revealed a loopback HTTP relay advertised alongside a working pinned
  Direct route. Filter unsupported alternatives at the client boundary. The new test covers
  this and preserves pinning. A second run used an external Codex profile, since the debug
  conversation fixture lacks full chat endpoints.
- Android 16 arm64 emulator, actual Expo debug build, paired over pinned Direct E2EE and
  reopened the same grant after force-stop. Chromium 147 used the shared browser SDK via
  a local Hub and sent a unique prompt to the same Runtime. Real Codex replied
  `PHASE3-637fee`. The browser received sync events and Android displayed the same reply.
  This is a browser SDK probe, not the final Web product. iOS build in progress.
