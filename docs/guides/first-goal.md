# Track your first goal

Create a goal for Friday’s release, give it one open task, and find the progress update when you come back.

## Before you start

Send a short message in the main chat and check that your assistant replies. If you still need to [choose a runtime and model](runtime-model.md), do that first. This example uses information you type yourself. You can leave message sources disconnected.

## Create a goal

In the main chat, ask your assistant:

> Help me track Friday’s release. Create a goal called Friday release and add one task: verify the installer checksum.

While the assistant works, the status below the messages updates as it creates the goal and adds the task. Quick changes are grouped in the chat. Click the status to see each recorded step in the run timeline. You can inspect a step and keep the window open as later steps arrive. If the assistant replies in several messages, the status stays visible between them and clears when the turn ends. Use **View trace** above the reply to reopen the timeline.

Open **Goals** and look for **Friday release**. Select the goal to open its details. In the details menu (**…**), choose **View rules, tasks, and schedules**. Under **Tasks**, look for **Verify the installer checksum**. The task should still be open.

## Start from a GitHub template

In **Ideas**, choose **Follow GitHub releases** or **Track GitHub star milestones**. Enter a public repository such as `octocat/Hello-World` or paste its URL, such as `https://github.com/octocat/Hello-World`. The preview shows what the goal checks, the access it needs, the daily schedule, and which changes trigger an update.

Choose **Review in Main Chat** to open an editable draft. You can change the schedule or notification conditions before confirming. Browsing the templates and preparing the draft make no requests to GitHub.

## Ask for a progress update

Back in **Goals**, open the **…** menu on the **Friday release** row and select **Open goal conversation**. This is the conversation to use when you have more information about this release.

![Friday release in the Goals list with its menu open. Open goal conversation is the first option.](../assets/first-goal/open-goal-conversation.png)

_In the Goals list, the menu on the right opens the conversation for this goal._

Ask the assistant to publish its findings:

> Read the open tasks for this goal. Publish a progress update that names the remaining release check.

## Find the update

Open **Tasks** and look for the **Updates** panel. If the window shows tabs, select **Progress**. Find an entry linked to **Friday release** and check that it mentions the outstanding checksum. The assistant may use a different headline.

![An Updates entry says the installer checksum still needs verification and links back to Friday release.](../assets/first-goal/published-update.png)

_The update names the remaining work. The goal name below it takes you back to Friday release._

You can also open the goal from **Goals** and look under **Activity**. If you see only a chat reply, confirm that you used the Friday release conversation and explicitly asked it to publish a progress update.

## Continue later

When you have verified the checksum, reopen the same goal conversation, add the result, and ask the assistant to update the task. For a check at a particular time, see [Schedule a check-in](schedules.md).

_The figures show desktop app components rendered with example data._
