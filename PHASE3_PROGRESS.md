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
- [ ] Bind encrypted clients to Identity and exercise revocation and restart.
- [ ] Share the restricted Gateway, Runtime-owned Direct and outbound Hub in headless mode.
- [ ] Consolidate the relay and verify the standalone entry point.
- [ ] Use Runtime + account profiles with multiple routes. Check native and browser crypto feasibility.
- [ ] Record verification and remaining risks, then pause for joint architecture review.

## Stage 2 · after review

Finish Mobile and Web products on the shared SDK, Desktop and CLI controls, switching and recovery,
cross-device workflows, operations, installation artifacts and real network verification.
Open an independent draft PR. Do not merge.

## Log

- 2026-12-13 · Checked GitHub pull refs and merge base. No upstream edits.
