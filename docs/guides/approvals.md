# Approvals and permissions

There are three decisions you may encounter: letting a connector read a source, allowing a runtime tool to act, and answering a question about a tracked task.

## Answer a task question

Open the task awaiting a decision. Read the question, the assistant’s proposal and what it intends to do next. In this example the checksum has been verified and the assistant asks whether to publish a release checklist.

![A task asks whether to publish the release checklist and offers feedback or confirmation.](../assets/approvals/example.png)

_The proposal and next action are visible before you answer. Include feedback if you want the plan changed._

Choose **Confirm and continue** to approve the proposed next step, or give feedback and request changes. Reopen the task if the result is uncertain. Check whether your reply was saved before submitting another decision.

## Grant source access

Review the provider account and the requested scopes when connecting a source. Disconnecting collection for one assistant and revoking the provider’s credentials have different effects. The [Feishu walkthrough](sources.md) shows both.

## Review a runtime request

Read the tool, command or file target before approving. Pi’s ask mode can request approval for commands and file writes. A task confirmation answers a workflow question; the runtime can still ask separately for permission to perform the underlying operation.

On macOS and Windows, open the pet panel to review a short command or an app control request. For a command, **Approve once** allows that command only. For app control, it allows viewing and controlling the named app until the current run ends. Choose **Review request** to open the conversation for details, other permission options, or a request that needs more input.
