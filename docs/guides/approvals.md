# Approvals and permissions

There are three decisions you may encounter: letting a connector read a source, allowing a runtime tool to act, and answering a question about a tracked task.

## Answer a task question

Open the task awaiting a decision. Read the question, the assistant’s proposal and what it intends to do next. In this example the checksum has been verified and the assistant asks whether to publish a release checklist.

![A task asks whether to publish the release checklist and offers feedback or confirmation.](../assets/approvals/example.png)

_The proposal and next action are visible before you answer. Include feedback if you want the plan changed._

Choose **Confirm and continue** to approve the proposed next step, or give feedback and request changes. Reopen the task if the result is uncertain. Check whether your reply was saved before submitting another decision.

On macOS, the pet bubble previews the message while the app is in the background. A grouped reminder shows the first two previews, with requests needing your attention first. You can hide previews in Pet settings.

## Grant source access

Review the provider account and the requested scopes when connecting a source. Disconnecting collection for one assistant and revoking the provider’s credentials have different effects. The [Feishu walkthrough](sources.md) shows both.

## Review a runtime request

Read the tool, command or file target before approving. Pi’s ask mode can request approval for commands and file writes. A task confirmation answers a workflow question; the runtime can still ask separately for permission to perform the underlying operation.
