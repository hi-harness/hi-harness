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

## Stage 1 · in progress

The earlier checkpoint at `88fc9271` established connectivity. It did not finish the
architecture. The following checklist supersedes that checkpoint.

- [x] Verify the branch base and isolate Runtime data.
- [x] Bind device keys to Identity and exercise live native and browser sessions.
- [x] Remove parallel connector plugins and their special management interfaces. Keep
      encrypted Direct and outbound Hub on the standalone Runtime.
- [x] Integrate the one relay with the root workspace, lockfile and automated checks.
- [ ] Run the actual Web app on the Client SDK, Contracts and Secure Transport. Retire
      its local wire protocol, cryptography and business client.
- [ ] Share a verified Runtime and account connection profile across Web and Mobile.
      Check route changes, separate accounts and one device grant across routes.
- [ ] Recheck Identity, Gateway and transport boundaries with the final code, then
      deliver one architecture review bundle. No push, PR or merge in this stage.

## Stage 2 · after joint review

Product and connection UX, complete workflow acceptance, real public networks, operations,
packaging and deployment. Open a separate draft PR. Do not merge.

## Log

### Earlier connectivity checkpoint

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
  `c0e62463`. This checkpoint was reopened for architecture work.

### Architecture completion

- 2026-12-13 · Reopened the first stage. Retain the restricted Gateway bridge and the existing Phase 1 TLS path.

- Moved the sole relay, CLI, operator dashboard and analytics to apps/hub. Integrated
  Hub and Web with pnpm, project references and root checks. Reused the existing
  workspace file API for private writes. The new Web dependency made the optional
  expo-camera peer resolve Desktop's React DOM on Mobile. Pin the matching existing
  Web version as a Mobile development dependency. Strict install and frozen install pass.
- Runtime now owns Direct and outbound Hub. Removed the two plugin implementations,
  their vendor copies, Plugin SDK port, special Desktop credential routes and Gateway
  hooks. Known obsolete connectors are denied activation. Device Grant IDs now drive
  one list, rename and revoke flow. All ticket types use POST /v1/devices/pairing.
- First rerun passed the eight relay tests, nine Identity, Swift, Desktop and Gateway
  checks, and ten remote access scenarios including six obsolete connector cases.
  Enabled the Direct listener before verifying that a guest cannot obtain a ticket.
