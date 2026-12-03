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

## Update an installation

Verify the replacement DMG against the checksum supplied for that release. For example, run `shasum -a 256` followed by the path to the DMG. Quit the running app, replace it in Applications, then reopen it. The default public build uses manual updates and retains the user data directory.

## Manage local storage instances

Open **Settings → Storage Space** in the desktop app that runs your local Runtime. Under **Storage instances**, create an instance with an available storage format, then start migration to that instance. The instance row shows its migration and catch-up status.

Once the instance offers **Set as primary**, review the confirmation and choose **Restart and switch**. The Runtime verifies the switch during startup. Check the **Primary** label in **Storage instances** after the Runtime comes back online to see which instance is active.

An offline SQLite follower can take a fresh copy after a primary switch if its file identity and last applied change match the recorded replication history. When the Runtime offers **Retire** for a follower it cannot safely recover, retiring the instance removes it from replication and preserves its files for inspection.

After a verified primary switch, you can retire the caught-up original default SQLite instance and then use **Clean up** when it is available. The Runtime checks the recorded file identity before deleting it. Retiring an original instance with an explicitly configured path preserves its database file.
