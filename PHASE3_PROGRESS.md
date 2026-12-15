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

## Stage 1 · complete, ready for joint architecture review

The working product code is `40a436be`. The earlier `88fc9271` checkpoint proved
connectivity. Its plugin and browser descriptions below are historical. Only the five
outcomes in this table define this stage. No push, PR or merge.

| Required outcome                        | Current owner and code                                                                                                                                                                                                                                                                                             | Evidence                                                                                                                                                                                                                                                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One Runtime entry for Hub and Direct    | [Runtime](apps/runtime-service/src/bootstrap/remote-access.ts) owns the outbound Hub connection and the encrypted endpoint on the existing Direct listener. Both use [one host](apps/runtime-service/src/bootstrap/remote-host.ts). The two plugin implementations and Plugin SDK transport port are gone.         | [Desktop proxy tests](tests/accounts/remote-access.e2e.test.mjs) cover both paths, existing accounts, Guest upgrade, revocation, restart and rejection of the old connectors.                                                                                                                                        |
| One Relay in the workspace              | [apps/hub](apps/hub/src/server.js) serves the CLI and all integration tests. The separate Web relay has been removed.                                                                                                                                                                                              | Root install, build, CI scope checks, [Relay tests](apps/hub/tests/service.integration.test.mjs) and standalone CLI smoke run passed.                                                                                                                                                                                |
| One client business and security stack  | [Browser](apps/web/src/browser.ts) supplies WebCrypto key storage and browser trust. [Mobile](apps/mobile/src/transport/encrypted.ts) supplies native adapters. Both use [Secure Transport](packages/secure-transport/src/connection.ts). [Web actions](apps/web/src/runtime.ts) use the Client SDK and Contracts. | The built Web application completed a Codex turn, restored it after reload, and received an Android turn. Both native clients saw both turns.                                                                                                                                                                        |
| One account profile with multiple paths | [Profile binding and route selection](packages/secure-transport/src/connection.ts) use verified Runtime and account IDs, the grant ID and the pinned host key. Each physical client has its own grant.                                                                                                             | [Web integration](apps/web/tests/hub-e2ee.integration.test.mjs) stops Direct during a live subscription, resumes via Hub and checks account isolation. [Runtime tests](apps/runtime-service/tests/hub-access.unit.test.mjs) check the grant before and after route changes. No write or one-use pairing is replayed. |
| One source of business authority        | [Identity](packages/identity/src/accounts.ts) issues and validates the account session and grant. [Gateway](packages/gateway/src/server.ts) enforces remote routes. [Transport](packages/secure-transport/src/server.ts) delegates key enrollment and authorization to Runtime.                                    | [Identity tests](packages/identity/tests/device-access.unit.test.mjs) and the Runtime tests cover key binding, denial of session IDs as bearers, logout, expiry, revocation, disallowed management routes and redaction.                                                                                             |

The local bridge remains intentional. It uses process-local handles to pass
the verified device context through Gateway. The encrypted host metadata cannot authorize
requests by itself. Original Phase 1 TLS profiles retain their credentials and trust policy.
Experimental Web and plugin bindings from #323 require a new invitation.

## Stage 2 · after joint review

Product and connection UX, complete workflow acceptance, real public networks, operations,
packaging and deployment. Open a separate draft PR. Do not merge.

- Recheck incoming links during cold start with a saved offline profile. When the
  simulator was still loading Metro, the old failed connection sometimes remained on
  screen. Opening the invitation after startup worked on both platforms. The cause
  and behavior in release builds are unverified.
- Direct Web requires a browser-trusted certificate chain and an allowed Web origin.
  Mobile uses its native TLS adapter. A Web operator still controls the served code.
  No public deployment, physical handset, external-network or release-readiness claim.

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

- Removed the Web wire client, cipher implementation, invitation parser and alternate
  business API. Mobile and Web use the same secure channel, verified account profile
  and SDK adapter. Browser signing keys stay non-exportable in IndexedDB.
- Built the actual Web site. Chromium opened a fragment invitation over a local Hub,
  sent a real Codex turn and recovered it after a page reload. The iOS simulator and
  Android emulator used pinned Direct E2EE to read that same turn. A second turn sent
  from Android appeared in both iOS and Web. Three grants were simultaneously online.
  These checks used disposable data, loopback and development clients, not public networks.
- The combined Direct and Relay test passes a live route switch using a single grant.
  Two lower-level session recovery tests caught a missing error code on a test channel.
  Preserve authenticated session-expiry recovery without ever retrying a write.

- The encrypted transport now handles only public-key enrollment, authenticated
  frames, connection state and liveness. Device names, local aliases and models
  are managed by Runtime, scoped to a verified Identity grant. Removed the old
  transport list, rename and profile API. Tests exercise these actions through Gateway.
- Replaced Web's stand-in Relay with the workspace process in integration tests.
  Two isolated accounts, restored credentials, blocked cross-account attachments,
  rejected altered identities, replay and revocation passed. A lost encrypted pong
  returns control to SDK reconnect. The channel fixture now preserves the production
  session error code. All 30 focused checks passed before the final route tests.

- Root checks, the Web production build, 29 mobile tests, both mobile bundles,
  and both documentation pages with 31 local links per language passed. A live
  WSS subscription reconnected via Hub when the Direct listener was stopped.
- The combined run first passed 94/98. All four failures came from the rename
  response losing the updated device name when profile management moved to Runtime.
  Reuse the device list projection for rename and retain all four assertions.

- Final verification on `40a436be` passed the unchanged 10 account scenarios, then
  98/98 combined cases with zero skips. The 29/29 mobile run overlaps that suite.
  Workspace checks (69 packages), root build, production Web build, iOS/Android
  Metro bundles, and Relay CLI health, role separation and shutdown passed.
- Final live rerun with isolated test data used a Chromium production Web bundle
  through a local Hub, plus iOS Simulator and Android Emulator development clients
  through pinned HTTPS/WSS Direct. Real Codex returned `P3-MXKQILP9` from a Web
  prompt and `P3-ANDR-74` from Android. All screens showed both replies. Runtime
  reported one conversation and three online grants. The browser retained one
  non-exportable signing key, both available routes and no pairing code.
- Evidence is under `.cache/phase3-review/final/`. The review archive includes
  source, baseline diffs, test logs and screenshots. Temporary services and both
  test simulators were stopped. No routine Desktop installation or data was changed.

## Review follow-up · 2026-12-14

- Starting heads for #305, #309 and #346 were 5b3946da, 96bafd2b and bf758f1b.
  Keep each change on its owning branch and carry it forward without rewriting history.
- #305 · d51bcbe9 refreshes the TLS context and host/origin lists together on
  address changes. An authenticated WSS connection survived a simulated interface
  change. Fresh requests with previous Host and Origin values were rejected.
- #309 · dfb219a8 reserves attachment metadata before writing file contents.
  b62169ff scopes iOS socket callbacks by task object. 73b2aead bounds image
  previews per transport and corrects SVG export names. cd74a88f discards stale
  reference requests and retains failed side chat and output rule edits for retry.
  The earlier goal selection and Android response fixes remain in place.
- #346 · dadb09a7 carries the changes forward with root certificate verification.
  13485e9e saves the retired SecureStore reference in the profile transaction.
  Cleanup runs separately and can retry on startup or foreground. No private key
  material enters SQLite. The failure case kept the replacement login, the other
  method and the draft, and cleared the old identity on retry.
- Targeted checks on the Phase 3 stack passed 34 mobile tests and 7 service
  scenarios covering Direct, Hub, WSS, file rollback and Desktop interop. Phase 2a
  also passed its 25 mobile and 5 service cases. Counts overlap across branches.
  A macOS Foundation probe used the Swift registry methods with distinct
  URLSessions issuing identical numeric task IDs. Both late-removal cases passed.
- Limits · SecureStore failure was injected with a test adapter. No native app
  rebuild, device UI run, real Wi-Fi handoff or full CI run in this follow-up.
  Review conversations remain available for reviewer confirmation.

## Main sync · 2026-12-14

- #305 · e654e64c brings in main 056c954e. The Chrome extension keeps its
  cancellation signal and the CLI passes host credentials separately.
- #309 · e8ec8595 carries #305 forward. The SDK and Gateway accept attachment
  IDs for both full snapshots and send receipts. The Runtime keeps side chat
  artifact presentation and the new goal progress media handling.
- #346 carries #309 forward from 581c984f. The macOS bridge keeps the scoped
  reference errors, pairing failures and the plugin upgrade error. The existing
  history includes Feng's 115230b9.
- All three workspace checks passed. Phase 1 passed the SDK compilation and
  four focused tests. Phase 2a and Phase 3 passed workspace type checks and
  12 and 21 focused tests respectively, with overlapping coverage. Tests used
  isolated local services, a local relay and a fixture Harness for attachments.
  The receipt matched the saved message and its attachment in the next snapshot.
- The Swift bridge passed a syntax check. No app packaging, device UI or public
  relay run was performed for this sync. GitHub CI is tracked on the PRs.

## Plugin management sync · 2026-12-14

- #305 · 1b511987 integrates main 1b823639 including #326. Plugin CLI commands
  coexist with Runtime account and device commands.
- #309 · b8ac31b2 keeps both locked parser versions. No mobile source changed.
  In isolated callback checks, late goal and reference responses were ignored,
  and failed side chat and output saves could be retried.
- #346 retains #355 and #356. The Runtime still rejects retired connectors on
  activation. The new package manager also checks before replacing an installed
  version. The desktop and main chat continue to direct users to Multi-device.
- All three branches passed pnpm check. Focused test counts were 4, 39 and 64
  respectively, with some overlap. The Phase 3 tests include both legacy
  connector IDs, plugin trials, permissions, rollback and Direct and Hub access.
  No native device UI, installer builds or public relay tests in this sync.
