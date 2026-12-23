# Signed organization packages

An installed desktop can activate one trusted organization package before login. This is privileged native code running as the current user, with the same filesystem and network access as the host. The permission list describes integrations for review. It does not sandbox JavaScript. Ordinary npm plugins, local trials, chat and the Gateway have no installation API for this format.

## Install and recover

Open **Organization plugins** on the welcome page or under **Settings → Plugins**. Select a public Ed25519 key supplied by an administrator and verify the SHA-256 of the PEM file through a separate channel. Managed devices can provision `organization.pub` in the installed data directory ahead of time. Choose a `.hhpack`, review its version, permissions and digest, then confirm and restart. Use a key reserved for this organization. A key embedded in a package cannot establish trust.

The next launch selects the profile derived from the public key and package ID. The personal directory keeps its original configuration. An upgrade must increase the three-part release version. A rollback selects the previous revision without reverting persisted data. A failed pending startup selects the previous revision or personal mode on the next launch. Switching to personal mode or uninstalling leaves the profile, trust key and cached revision directories on disk. Quit the application fully before removing a retired cache. Uninstalling does not revoke upstream credentials.

If a damaged installation prevents opening the UI, quit the app and use the bundled Node executable with `app/dist/desktop.js organization <data-directory> <resources>`. Send `{"action":"status"}` on stdin. Send `{"action":"personal","generation":"<generation from status>"}` in a new invocation and reopen the app. The directory must be the original installation data directory.

## Build and integration contract

Use `createOrganizationArchive` from `@hi-harness/plugin-sdk/validate` with an external signing key. Format 1 is a ZIP with `manifest.json`, a detached Ed25519 `manifest.sig` and a list of regular files with SHA-256 hashes. The SDK checks the OS, CPU, host API range, portable names, file set, UI digests and catalog before activation. The SDK verifies the installed tree again on launch.

- Generate `catalog.json` with `node scripts/build/plugin-catalog.mjs --organization <output>` in a distribution containing `organization-packages.json`. The installer merges extension, decision and channel registrations into the host catalog. Duplicate IDs and channel keys fail installation.
- `runtime/entry.mjs` exports `bind(services, {directory})` and `createRuntimeContribution({root, directory})`. Bind shared host dependencies before importing business code. Keep writes under the profile directory. `OrganizationRuntimeContribution` in `@hi-harness/runtime-service` lists supported services. The host retains storage, server ownership, deployment, local browser configuration and account authorization. The login provider ID must match the signed desktop descriptor.
- `presentation.js` installs `window.__hhOrganizationPresentation(react, jsxRuntime)` in the main document. Return a `DesktopPresentation` using the supplied React instance. Supply localized messages in the signed desktop metadata. The host keeps account credentials in the native bridge.
- Use `node --import ./scripts/dev/distribution.mjs --test tests/plugins/organization.integration.test.mjs` after building the public distribution. Test actual packages with a fresh local profile, including setup, normal start, return to personal mode and relaunch.
