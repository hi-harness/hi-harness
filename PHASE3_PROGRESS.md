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
- [x] Use Runtime + account profiles with multiple routes. Check native and browser crypto feasibility.
- [x] Record verification and remaining risks, then pause for joint architecture review.

**Status on 2026-12-13** · Stage 1 ready for joint review. Local commits only.
No product release, branch push, PR or merge.

### Open these files for review

1. [Identity](packages/identity/src/accounts.ts) owns one pending invitation per account,
   including Phase 1 TLS. Key-bound sessions use the existing session and grant lifecycle.
   [Runtime host](apps/runtime-service/src/bootstrap/remote-host.ts) owns a host key and
   authenticated device metadata. Restoring metadata cannot restore a revoked grant.
2. [Runtime access](apps/runtime-service/src/bootstrap/hub-access.ts) connects outbound to
   [the relay](hub/service/server.mjs) and accepts encrypted Direct on the HTTPS listener.
   Both use [one cryptographic endpoint](packages/secure-transport/src/server.ts). After
   proof of possession the existing private loopback bridge resolves a memory-only handle
   through the same restricted Gateway policy used for Direct TLS. The local administrative
   Gateway stays separate. Plugin management is owner-scoped. Matching Hub settings reuse
   the built-in connection.
3. [Mobile](apps/mobile/src/session/connection-manager.tsx) stores a profile by verified
   Runtime and account. Direct and Hub can reach the same device grant. The
   [channel](packages/secure-transport/src/wire-channel.ts) can select a different route
   during a handshake. Retrying a write with unknown outcome needs business semantics.
   The browser probe uses the shared SDK. Shipping the Web UI on that SDK is Stage 2.

### Decisions and remaining risks

- Keep the restricted loopback bridge for now. It preserves the existing HTTP, WSS and
  authorization behavior. Credentials for the Desktop and the host never cross the bridge.
- Keep the two optional connector entry points for the development build. They no longer
  create independent transport authorities. Prefer the built-in paths for the product.
- The original Phase 1 TLS flow passed regression. An installation running an older
  **unreleased #323 encrypted prototype** has a different binding format or host key.
  This branch cannot restore those prototype bindings. Use isolated data for review.
  Decide how to retire those development grants before testing an in-place upgrade.
- Native checks used emulators and app links. The browser check ran a real SDK session in
  Chromium, without the product Web UI. No physical device, public relay, external network,
  release build, complete approval workflow or independent cryptography audit is claimed.
  Verify route changes during an active run and secure-store write failure recovery in Stage 2.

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
  This is a browser SDK probe, not the final Web product.
- iOS 26.5 Simulator used a locally signed Expo debug build. An earlier unsigned build
  lacked a Keychain entitlement. Signing fixed secure storage. Pairing, live sync and
  re-opening the same grant passed. After restarting the Runtime and app, the first
  account still saw `PHASE3-637fee`. A second account started with an empty chat, then
  received a second real Codex answer `PHASE3-1e1ff3` live from Chromium via Hub.
  Both runs used disposable accounts and the same Runtime ID. No physical phones or
  public networks were used. Local screenshots and redacted probes are in `.cache/phase3/`.
- Removed the transport-owned device store. Only the wire test fixture has an independent
  device list. The connector adapters now borrow the same Runtime host and filter by owner.
  Concurrent Direct connectors passed the cross-account isolation and independent-close check.
- `pnpm check` and `pnpm mobile:check` passed. The first combined suite passed 75 of 78.
  The native bridge and two desktop flows exposed a duplicate Hub registration conflict.
  A matching connector now observes the Runtime-owned connection and releases only its own
  handle. Different Hub settings are rejected. The native test now checks all three invitations
  against the Runtime host key and verifies that the Hub stays connected. All 4 desktop
  platform checks then passed, including Chinese and English pairing controls.
- Removed the last transport-side invitation cache. Identity now checks client limits and
  the optional connector owner before consuming the code. 28 focused checks passed.
- Final revision passed `pnpm check`, `pnpm mobile:check` (29 tests and both platform
  bundles) and a separate 78-test run with no skips. The suites overlap. The latter includes
  Swift DesktopAccounts, browser pairing controls, SDK, Identity, Direct, Hub, connector,
  relay and attachment checks. `pnpm docs:build` built 21 pages per language. Opened both
  request guides in Chromium and checked 31 local link references per page.
- Final live check after Runtime restart restored the previous conversations on both
  simulators. Paired both with a third test account. The Runtime reported Android, iOS
  and Web online simultaneously. Chromium sent a prompt through a local relay with
  loopback HTTP explicitly enabled. Real Codex returned `PHASE3-d4e229`. Both apps
  displayed that answer via pinned HTTPS/WSS Direct E2EE. See `browser-final.json`,
  `live-devices.json`, `android-final.png` and `ios-final.png` in the local evidence folder.
  Shut down the isolated Runtime, relay, Metro and both test devices. Rechecked #323 at
  `c0e62463`. Pause here for architecture review.
