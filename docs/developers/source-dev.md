# Run from source

Start the desktop development stack on macOS or run the service on its own.

## Install dependencies

Use Node.js 22.19 or later and pnpm 10.32.1. On macOS, install the Xcode Command Line Tools. Run the following command from the repository root.

```sh
pnpm install --frozen-lockfile
```

## Start a development process

On macOS, start the runtime and desktop app together:

```sh
pnpm dev
```

To work on the service alone, use:

```sh
pnpm runtime:dev
```

## Verify a change

Run `pnpm check` and the tests that cover your change. `pnpm check:full` builds the workspace and runs its broader checks. Native coverage depends on the host platform.

## Pick a verification path

| Change        | First check                                          | Observable result                                                          |
| ------------- | ---------------------------------------------------- | -------------------------------------------------------------------------- |
| Public docs   | `pnpm docs:build`                                    | Serve `dist/docs/` with a static file server and open the changed article. |
| Goal behavior | Run the relevant goal test, then the package checks. | The goal, task and progress records agree with the user-visible result.    |
| Local plugin  | Enable the example plugin and read its status.       | The host returns the expected JSON from the registered handler.            |

The desktop development script checks whether its local runtime is already available. If the port is occupied, identify the existing instance before starting another one.

To check desktop appearance, select Blue below **Dark mode** in **Settings → General**, switch modes, and reopen the app. Check that the blue swatch and primary buttons keep their color. On the Goals page, check the space above the heading and below the last starter card in English and Chinese. In a short window, scroll to the last card. Open the assistant panel and check the icon tabs and the text-width underline in both activity and schedule filters. For a pet with gaze frames, move out and back within 250 ms to check that the current pose holds. Check transitions between gaze and idle for stray pixels from adjacent frames. In **Output rules**, change the start and end times and restore the default hours. In **Models**, check the conversation, event handling, and image generation groups, including their pickers and configuration dialogs. Open **Create goal** and verify that focus starts on the heading and that Tab reaches the close button and the form.

### Verify packaged storage migration

After building the workspace on macOS, run the packaged Runtime test from the repository root. It checks controlled startup migration, primary switches, synchronous writes and file cleanup. The default input is synthetic.

```sh
node --test --test-name-pattern='the packaged host copies SQLite' tests/runtime/packaged-runtime.platform.test.mjs
```

Set `HH_TEST_DESKTOP_APP` to an extracted `.app` to test that candidate's bundled Runtime and Node. For a large-data acceptance run, set `HH_TEST_REAL_STORAGE_SOURCE` to a closed, checkpointed SQLite database larger than 5 GB. The harness copies the source to a private temporary profile, checks that the two files have different identities, and performs all writes and cleanup inside that profile. Large-data runs verify both logical and physical copies against their source and report migration timings, SQLite metadata and sampled disk use without printing record contents.

To test the v1 to v2 upgrade and subsequent switches between v2 instances, run:

```sh
node --test --test-name-pattern='the packaged host upgrades to split SQLite' tests/runtime/packaged-runtime.platform.test.mjs
```

For this test, set `HH_TEST_REAL_SPLIT_STORAGE_SOURCE` to a closed, checkpointed v1 database larger than 5 GB. The same private profile isolation applies. The split test performs logical copies and reports migration timings, row counts and sampled disk use.

## Build the standalone desktop client

Run `pnpm build:desktop` on the target platform. On macOS, the result is `.runtime/products/hi harness Desktop.app`. The standalone client runs without a system Node.js installation. On Windows x64, install the .NET 10 SDK for the WPF build. The command writes a portable desktop client to `.runtime/products/windows-desktop/`, including Node.js for the WebView transport and desktop companion. Launch `HH.Desktop.Windows.exe` and select a connection file, or pass `--connection <file>`. See [Configuration and data](../reference/config.md) for the connection fields.

The public Windows installer starts its own Runtime Service. On first launch, enter a display name to continue with a local account. A desktop account sign-in is optional.

## Build and start the Runtime Service

Run `pnpm build:runtime` and copy the entire `.runtime/products/runtime/` directory, preserving symbolic links, to a machine with the same operating system and architecture. It contains Node.js, the selected Harness plugins, and the distribution's resources.

Configure account credentials and Harness profiles on the service host. From the product directory on macOS, run `HH_CONFIG=/absolute/path/hh.json ./hh-runtime`. On Windows, set `HH_CONFIG` to the absolute configuration path and start `hh-runtime.cmd`. For direct HTTPS, see [Configuration and data](../reference/config.md).

## Use the command-line client

With the Runtime Service running, set `HH_URL` to its HTTP(S) URL and `HH_API_TOKEN` to an account token. Set `HH_AGENT_ID` to select an Agent. Run `./hh` from the Runtime product directory on macOS or `hh.cmd` on Windows. From the repository root, run `pnpm exec tsc --build packages/client-sdk` once and use `pnpm hh` in place of `./hh`.

```sh
./hh memory generate --profile codex --text "Project Cedarviolet uses checklist R17 for each release."
./hh memory recall --query "Cedarviolet checklist" --mode keyword
./hh chat send --profile codex --text "Which checklist does Project Cedarviolet use?"
```

Generation opens a sidechat and waits for background extraction to produce a record citing the submitted message. The service can decide that a source does not warrant a memory. Configure a working generation model and enable the Memory Store. Chat uses the selected Runtime and its memory settings, including any configured relevance assessment or local recall fallback.

Commands print JSON. Recall includes the server's partial-result status. Generation waits up to 20 minutes by default and Chat waits up to 2 minutes. Use `--wait-seconds 0` to return after submission, or pass `--request-id` to reuse the same submission identity on a retry. Timing out leaves the server-side work running.

## Package a macOS disk image

On Apple silicon, use the official standalone Node.js 22.x distribution (22.22.3 or later), Xcode Command Line Tools, and Swift 6.2 or later on your path. Run `pnpm package:mac:unsigned` for a local build. The DMG and SHA-256 checksum are written to `.runtime/macos-dist/unsigned/`. This package includes the desktop client, Runtime Service, local launcher, and Node.js.

To distribute a signed package, configure a Developer ID signing identity, run `pnpm package:mac:signed`, and notarize the result. The public distribution uses manual updates by default. Release settings live in `distributions/public/config/desktop-release.json`.
