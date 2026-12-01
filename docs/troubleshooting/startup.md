# The service will not start

Check the host and the local development process.

## Choose a supported entry point

Use `pnpm dev` for desktop development on macOS. Use `pnpm runtime:dev` for service-only development. Confirm the Node.js and pnpm versions in the repository README.

## Read the startup error

Look for a conflicting development port, a running instance or an authentication mismatch with the configured runtime. Identify which process owns the port before stopping it.

## Report the failure

Include the command, platform, source revision and first relevant error in a report. Remove credentials and private paths before sharing logs.
