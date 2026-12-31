# Connect a message source

Follow one Feishu document and trace a change from the document to a goal. Use a document you own for the first trial.

## Connect the account

1. Open **Settings → Connections → Discover** and choose Feishu. On first connection, the desktop app prepares the required CLI.
2. Follow the instructions to create the Feishu app, return to the connector and complete authorization. Select the account that can read your test document. A workspace administrator may need to approve a permission.
3. Open Feishu under **My connections**. Choose **Follow a document** and paste a Docx, Wiki, or folder link. For a first test, use one Docx file.

![The Following list contains Friday release checklist and the Follow a document action.](../assets/sources/example.png)

_A document in Following is in the collection scope. The initial read establishes its baseline._

## Make a change you can recognize

After the first sync, add a distinct line to the document, for example “Installer checksum verified for Friday.” Wait for a later collection and inspect the incoming event in activity. Check both its source and the changed content. Following the document before making the edit makes the two states distinguishable.

## Check whether the change advances a goal

Open **Settings → Models** and check **Processing model** under **Event handling**. For new accounts, the default is **Use Main Chat model**. When that model is available, hi harness reviews incoming events every five minutes by default. You can change the interval. You can also choose **Use a dedicated model** or **Collect events only**. Upgrading keeps your previous choice.

Keep **Friday release** active and make a relevant edit. After the next review, open the goal’s **Conversation** and **Progress**. A recorded event may not call for a follow-up. See [A goal did not react](../troubleshooting/no-event.md).

If Main Chat reviewed the event and missed an important update, open the event in Activity and choose **Follow this**. Select the active goal, add a note if needed, then choose **Confirm follow**. Main Chat receives the selected event with its original routing request. Long messages can appear as previews.

To use Gemini, select **Use a dedicated model** under **Event handling** in Settings or during setup. Choose **Gemini Decisions** and enter a [Gemini API key](https://aistudio.google.com/apikey). This key is separate from the one used for chat. Keep the default model and endpoint unless you use a trusted proxy. **Test connection** sends a sample and uses a small amount of API quota. After you save, the service can send event context to that endpoint for routing and memory decisions.

## If the service restarts during a follow-up

If the service prepared a follow-up but had not submitted it, it checks the original goal and reads the current rules and eligible memories again. For example, a supplier’s message can still quote last year’s 82% threshold after you change your goal to 75%. The message keeps the quote and the goal supplies the updated rule.

A paused goal waits until it resumes. A completed or canceled goal skips the pending follow-up. If the service has a record of submission, it checks the existing run to avoid sending the same event twice.

## Stop following

Remove a single document to narrow collection. Disconnect the connector to stop collection for this assistant. To remove the account authorization as well, use the separate revoke action. Other assistants sharing that authorization may need to reconnect.

## Find information and follow up in Feishu

After connecting, ask your assistant to find the project chat, check the latest release date and read a linked document. You can give it a Docx or Wiki document link without following the document first.

Open **Tool permissions** in the Feishu connection details. Enable document search, message sending, mail reading and sync, or email sending separately. If prompted, authorize the same work account in Feishu. Mail requires an active Feishu mailbox. New arrivals appear in Events from the time you enable sync. Search by keyword for older mail.

Specify the recipient and content when asking the assistant to send a message or email. If delivery is uncertain, check the conversation or Sent folder before trying again. Turning off a switch affects only the current assistant.

## Connect an MCP Server

In **Settings → Connections → Discover**, choose **MCP Server** and give the connection a name. Open the **MCP server** tab to configure it. To edit or reconnect later, select the named entry in **My connections**.

1. Choose Streamable HTTP (with Legacy SSE fallback on HTTP 405), Legacy SSE or Stdio. For Stdio, specify a trusted executable on the Runtime host that speaks MCP over standard input and output.
2. For HTTP, choose no authentication, a Bearer token, secret headers or OAuth 2.1 PKCE. Use the dedicated secret fields. A blank field keeps the saved value only for the same target and authentication settings. Changing them clears previous credentials on save.
3. Use **Test connection** to preview tools and **Save & connect** to apply settings. For OAuth, save first and click **Connect** to authorize in the browser.
4. Writes and tools with ambiguous intent are disabled by default. Tool names and annotations cannot guarantee read-only access. Use limited server permissions. If a write result is unknown, verify it in the source before trying again.

## Connect Feishu Project

Feishu Project (Meegle) uses a separate connection from Feishu chats and documents.

1. Open **Feishu Project** in **Settings → Connections**. Configure a remote MCP URL or a local Stdio MCP server. Enter credentials, save and click **Connect**. For OAuth, complete browser authorization.
2. Open **Watched spaces**. Add each project once. Enter a project key and optionally a comma-separated list of view IDs and work item types. **Only sync items assigned to me** requires a User Key. Supply an MQL query when required by the read tool.
3. Enable sync, save the watch settings and run **Test connection**. It reads the configured spaces without publishing events or changing checkpoints. Without an enabled watch, it only checks connectivity and tool discovery.
4. Each space starts with a quiet baseline. Changing its filters starts a new baseline. Later polls emit assignment, node, status, schedule and comment changes. If the query cannot apply a filter, return structured records or complete pagination, that space keeps its last checkpoint. Check the space diagnostics and select a compatible query tool.
5. Webhooks and polling share a change ID when they include the same project key, work item ID and update timestamp. Without a shared version, cross-source deduplication cannot be guaranteed.
