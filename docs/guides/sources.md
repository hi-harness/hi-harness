# Connect a message source

Follow one Feishu document and trace a change from the document to a goal. Use a document you own for the first trial.

## Connect the account

1. Open the connector settings and choose Feishu. On first connection the desktop prepares the required CLI.
2. Follow the instructions to create the Feishu app, return to the connector and complete authorization. Select the account that can read your test document. A workspace administrator may need to approve a permission.
3. Open the document-following section and choose **Follow a document**. Paste a Docx, Wiki or folder link. For a first test, use one Docx file.

![The Following list contains Friday release checklist and the Follow a document action.](../assets/sources/example.png)

_A document in Following is in the collection scope. The initial read establishes its baseline._

## Make a change you can recognize

After the first sync, add a distinct line to the document, for example “Installer checksum verified for Friday.” Wait for a later collection and inspect the incoming event in activity. Check both its source and the changed content. Following the document before making the edit makes the two states distinguishable.

## Check whether the change advances a goal

Receiving a source event and deciding to act on it are separate steps. Public desktop defaults start with event decisions disabled. To try automatic follow-up, configure and enable the decision service, keep **Friday release** active, then make a new relevant edit. Check the goal conversation and published updates. An unrelated change can be received without a goal update. See [A goal did not react](../troubleshooting/no-event.md).

## Stop following

Remove a single document to narrow collection. Disconnect the connector to stop collection for this assistant. To remove the account authorization as well, use the separate revoke action. Other assistants sharing that authorization may need to reconnect.
