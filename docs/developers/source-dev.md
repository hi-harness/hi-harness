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

## Build the standalone desktop client

Run `pnpm build:desktop` on the target platform. On macOS, the result is `.runtime/products/hi harness Desktop.app`. The standalone client runs without a system Node.js installation. On Windows x64, install the .NET 10 SDK for the WPF build. The command writes a portable desktop client to `.runtime/products/windows-desktop/`, including Node.js for the WebView transport and desktop companion. Launch `HH.Desktop.Windows.exe` and select a connection file, or pass `--connection <file>`. See [Configuration and data](../reference/config.md) for the connection fields.

## Build and start the Runtime Service

Run `pnpm build:runtime` and copy the entire `.runtime/products/runtime/` directory, preserving symbolic links, to a machine with the same operating system and architecture. It contains Node.js, the selected Harness plugins, and the distribution's resources.

Configure account credentials and Harness profiles on the service host. From the product directory on macOS, run `HH_CONFIG=/absolute/path/hh.json ./hh-runtime`. On Windows, set `HH_CONFIG` to the absolute configuration path and start `hh-runtime.cmd`. For direct HTTPS, see [Configuration and data](../reference/config.md).

## Package a macOS disk image

On Apple silicon, use the official standalone Node.js 22.x distribution (22.22.3 or later), Xcode Command Line Tools, and Swift 6.2 or later on your path. Run `pnpm package:mac:unsigned` for a local build. The DMG and SHA-256 checksum are written to `.runtime/macos-dist/unsigned/`. This package includes the desktop client, Runtime Service, local launcher, and Node.js.

To distribute a signed package, configure a Developer ID signing identity, run `pnpm package:mac:signed`, and notarize the result. The public distribution uses manual updates by default. Release settings live in `distributions/public/config/desktop-release.json`.
