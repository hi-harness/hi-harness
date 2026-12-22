# Track your first goal

Create a goal for Friday’s release, give it one open task, and find the progress update when you come back.

## Before you start

Send a short message in the main chat and check that your assistant replies. If you still need to [choose a runtime and model](runtime-model.md), do that first. This example uses information you type yourself. You can leave message sources disconnected.

## Create a goal

In the main chat, ask your assistant:

> Help me track Friday’s release. Create a goal called Friday release and add one task: verify the installer checksum.

In the main chat, the three bouncing dots disappear as soon as the first reply arrives. The assistant may send several replies in one turn. While the stop button is visible in the composer, the turn is still running. Select the assistant’s avatar and open the current run to see steps such as creating the goal and adding the task. The timeline updates as the assistant works. You can also select **View trace** above a reply to open the timeline.

Open **Goals** and look for **Friday release**. Select the goal to open its details. In the details menu (**…**), choose **View rules, tasks, and schedules**. Under **Tasks**, look for **Verify the installer checksum**. The task should still be open.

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
