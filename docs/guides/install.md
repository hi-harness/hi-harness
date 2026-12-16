# Install on macOS

Open the desktop app, set up your assistant, and get a reply on your own Mac.

## Check the package

The desktop installer supports Apple silicon and macOS 14 or later. Check **About This Mac** for both the chip and macOS version. Open [GitHub Releases](https://github.com/hi-harness/hi-harness/releases) to find the macOS installer. Verify the DMG against the SHA-256 checksum for the same release. If you are working from a checkout, follow [Run from source](../developers/source-dev.md).

## Open the app

1. Open the DMG and drag the application into **Applications**.
2. Eject the disk image and launch **hi harness** from Applications.
3. Choose **Create account** on first use or **Sign in** for an existing email account. Complete the assistant setup.

![The desktop account screen with Create account and Sign in tabs.](../assets/install/example.png)

_Choose the tab for your account before entering your email. This example shows the registration tab._

## Get a first reply

In settings, [choose a runtime and model](runtime-model.md). Send a simple question such as “What can you help me track?” in the main chat. A reply confirms that the selected runtime can reach a model. You can [track your first goal](first-goal.md) before connecting an inbox or granting notification access.

## Set up the ego lite browser

Open **Settings → General → Local tools and permissions** and install **ego lite browser**. The details show the download or installation stage and the percentage when available. At **Installed · Setup required**, select **Open browser to finish setup**. When you return to hi harness, it checks the browser status again and shows **Available** when the browser is ready.

## Update an installation

Verify the replacement DMG against the checksum supplied for that release. For example, run `shasum -a 256` followed by the path to the DMG. Quit the running app, replace it in Applications, then reopen it. The default build uses manual updates and retains the user data directory.
