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

Open **Settings → Storage Space → Storage instances** in the desktop app that runs your local Runtime. Each instance shows the number of databases and tables and the total storage used when available. Use the folder button to open the local directory. Create an instance and choose **Restart and initialize**. The desktop and local Runtime restart, then the Runtime copies data from the current primary and shows an estimated percentage and elapsed time. It uses a logical copy by default. The **Use a physical copy** option appears when the two storage backends support it.

The Runtime checks the new SQLite database before activating it. **Verify data against the source** also compares dataset row counts and content fingerprints and is off by default. **Make the new instance primary** is a separate option. Once the desktop receives migration status from its worker, it waits up to 600 seconds from the start of that worker's launch. If initialization fails before activation, the published primary returns to service. Use **Retry initialization** on the instance row to retry with the same options.

### Upgrade to split SQLite storage

A new installation starts with an empty SQLite v2 primary. If the current primary is SQLite v1 and its backend has registered, the Runtime copies the legacy file and verifies the result before switching to v2. A copy or verification failure leaves v1 primary. After a successful switch, v1 continues to receive synchronous writes for 24 hours. The Runtime then retires it and removes files with verified ownership 72 hours after retirement. The Storage Space page shows its retirement and cleanup schedule.

The public distribution includes the SQLite v2 backend. When the v1 backend is unavailable, the Runtime starts a new empty SQLite v2 primary and logs that it skipped the existing v1 data. It retains the v1 files and any existing instance records without scheduling their cleanup. Installing the v1 backend later does not merge the files into the active v2 database.

SQLite v2 stores account data in a shared database and gives each assistant separate databases for core records, events, conversations, statistics, and memory. Create another SQLite v2 instance if you want synchronous writes to multiple stores. Initialization runs at restart and leaves reads on the current primary unless you choose **Make the new instance primary**.

Failed v2 initialization attempts can leave private target directories for diagnosis. A retry uses a fresh directory and can require additional disk space.

### Switch or retire storage

Reads use the primary. The Runtime acknowledges writes after they commit on all enabled instances. An interruption between database commits can leave the instances with different data.

To change the read route, choose **Set as primary**, then **Restart and switch**. The desktop app restarts with its local Runtime, which verifies the target before switching. On supported instances, select **Switch online** to switch after a brief write pause without restarting the Runtime. Refresh any paginated results after an online switch. Check the **Primary** label to confirm the active read route.

Choose **Retire instance** to set the retirement delay and file retention period for a non-primary instance. By default, the instance keeps its current write routing for 24 hours and the Runtime keeps its files for 72 hours after retirement. Enter 0 to take the respective action immediately, or select **Clean up immediately** to retire the instance and clean up its files when you confirm. The option is off by default. The Runtime only deletes files with verified ownership. Once the files are cleaned up, choose **Delete record** and confirm to remove the retired instance from the list. An original instance with an explicitly configured file path retains its database file.

On startup, a managed Runtime can convert a legacy standard-only replication layout once all enrolled instances have caught up and their file identities are verified. Busy, incomplete or mixed layouts with legacy standard replicas keep their catch-up workflow and restart-only primary switching. Creating new standard instances is unavailable until those replicas are converted or retired. If only auxiliary streams remain, you can initialize another standard instance alongside the current primary. Retire the auxiliary streams and restart the Runtime to enable primary switching for that synchronous group.
