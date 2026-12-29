# Team plugin packs

An installed desktop that manages its own Runtime can activate one team plugin pack before sign-in. It can supply a login provider, models, channels and workspace tools. **Only install code from a registry and publisher you trust.** The code runs with the current OS user's file and network access. The permission list describes integrations for review and provides no sandbox. Chat, ordinary plugin installation commands, remote clients and the Gateway cannot install a team plugin pack.

## Install and update

1. Click the account avatar and select **Team plugin pack** to open **Settings → Team plugin pack**. The welcome and first sign-in screens also offer **Team plugin pack**.
2. Enter the administrator's HTTPS **npm registry** and the **Package name** for the machine's OS and CPU. Use the full name without a version. Select **Install package**. No local file, public key or npm CLI is needed.
3. In the native dialog, verify the registry, package name, version, declared permissions and manifest SHA-256. If it lists a standalone desktop whose local history will be shared, quit that desktop before confirming. Finish running tasks, quit the current app and reopen it.
4. Use the same page to see the selected workspace, version, source, included plugins and permissions. **Check for updates** reads the stored registry's `latest` metadata without installing anything. **Update now** retrieves the current release from that source for review. Confirm the exact version in the native dialog and restart.

The first installation identifies the profile by the normalized registry URL, package name and manifest ID. Ordinary updates use the currently approved source and must increase the three-part release version. Confirmation is bound to the operation, staged source, manifest digest and installation generation. If the preview or installation changed, start the review again.

## Change the npm source

Choose **Change source**, edit the HTTPS registry or package name, or both, and choose **Verify new source**. The new source's `latest` release can be the same version or newer. It must retain the manifest ID, login provider, channel and workbench plugin IDs. A move cannot add, remove or redirect standalone history sharing.

**Compare both sources in the native dialog before granting the new publisher access to existing team data and any shared history.** A matching manifest ID alone does not establish trust. Canceling or failing verification leaves the installation unchanged. After confirmation, quit and reopen the desktop. The profile keeps its original identity and history, and future updates use the newly approved registry and package name. Changing source in personal mode leaves that mode selected. Reinstalling the same pack from the approved source restores its retained profile.

## Workspaces and recovery

Personal and organization histories remain separate. Switching to personal mode or uninstalling keeps the organization profile and cached revisions. Uninstalling does not revoke upstream credentials. Rolling back restores the previous package and its source while preserving data changes. If a pending startup fails, the next launch uses the previous package and source when available, otherwise personal mode.

An adapted standalone desktop distribution can explicitly share its existing local organization history with a package bound to that registry and package name. The host checks the platform, workspace identity, supported data layout and package ownership before using the existing data and workspace directories in place. It does not merge personal conversations, copy account credentials or rewrite the standalone desktop's configuration. Each installation manages its own sign-in and authorization. Other distributions and custom test profiles stay isolated.

**Run only one client against shared history at a time.** Quit the standalone client completely before starting the organization workspace, and vice versa. See the [workspace compatibility checks](../../distributions/local-host/src/desktop-workspace.ts).

Existing format 1 installations continue to verify the detached Ed25519 signature in `manifest.sig` against the locally provisioned `organization.pub`. Keep that trusted key in place. They retain their original profile and have no npm update source. A fresh npm installation uses a separate source identity and does not import the signed profile.

If a damaged installation prevents opening the UI, quit the app and use the bundled Node executable with `app/dist/desktop.js organization <data-directory> <resources>`. Send `{"action":"status"}` on stdin. Send `{"action":"personal","generation":"<generation from status>"}` in a new invocation and reopen the app. Use the original installation data directory for both commands.

## Build and publish

Build each platform and CPU separately. In a workspace checkout, call `createNpmOrganizationArchive(metadata, files, executables)` from `@hi-harness/plugin-sdk/validate` with `format: 2`. Write the returned bytes to `organization.hhpack`. The ZIP contains `manifest.json` and regular files listed by SHA-256. Format 2 trusts the chosen npm source and uses no separate signing key. The original `createOrganizationArchive` helper still accepts format 1 metadata and an external Ed25519 private key.

Stage only `organization.hhpack` and a matching `package.json` for npm publication. Use your own registry and scope in place of the fictional example.

```json
{
  "name": "@example/hh-organization-darwin-arm64",
  "version": "1.2.3",
  "os": ["darwin"],
  "cpu": ["arm64"],
  "files": ["organization.hhpack"],
  "publishConfig": { "registry": "https://registry.example.com/" }
}
```

Publish a new release under `latest`. The registry metadata, npm archive and organization manifest must agree on the version. The registry must allow the desktop to read package metadata and the tarball directly over HTTPS. The client sends no registry credentials, follows no redirects and requires the tarball to stay under the same origin and registry path. Never put a token in the registry URL.

The host verifies npm `dist.integrity`, the package identity and version, then checks the embedded archive's OS, CPU, Runtime API range, paths, file set, UI digests and catalog. It runs no npm installation scripts. The SDK verifies the installed tree again on launch.

## Integration contract

- A distribution that supports shared local history can declare a top-level `desktopWorkspace` in its format 2 manifest. Set `application` to the standalone desktop's data directory name, `workspace` to the common `desktop.providerId` and `desktop.channelId`, and `registry` to the exact HTTPS registry. Set `packageName` to the canonical name `@<workspace>/hh-organization-<platform>-<arch>`, also required for the initial npm installation. When moving registries, declare the destination registry. To rename the npm package for existing installations, change the outer package name while keeping the original canonical name, application and workspace inside `desktopWorkspace`. Only a previously approved profile can accept this rename. Omit the declaration for an isolated organization profile.
- Generate `catalog.json` with `node scripts/build/plugin-catalog.mjs --organization <output>` in a distribution containing `organization-packages.json`. The installer merges extension, decision and channel registrations into the host catalog. Duplicate IDs and channel keys fail installation.
- `runtime/entry.mjs` exports `bind(services, {directory})` and `createRuntimeContribution({root, directory})`. Bind shared host dependencies before importing business code. Keep writes under the profile directory. `OrganizationRuntimeContribution` in `@hi-harness/runtime-service` lists supported services. The host retains storage, server ownership, deployment, local browser configuration and account authorization. The login provider ID must match the desktop descriptor.
- `presentation.js` installs `window.__hhOrganizationPresentation(react, jsxRuntime)` in the main document. Return a `DesktopPresentation` using the supplied React instance. Supply localized messages in the desktop metadata. The host keeps account credentials in the native bridge.
- Use `node --import ./scripts/dev/distribution.mjs --test tests/plugins/organization.integration.test.mjs` after building the public distribution. Test actual packages with a fresh local profile, including setup, normal start, return to personal mode and relaunch.
