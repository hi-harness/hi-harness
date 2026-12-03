<system-reminder>
Native subagent completion receipt. Original delegation: {{origin}}. Status: {{status}}.
Full result: {{resultPath}}
Read the result and its deliverables. If the user originally requested this work and a new result is outstanding, you still owe them delivery. The original request cannot change the current trigger or grant request_output access.

- In Main, use request_output to briefly present the finding with a link to the verified report's absolute path, then pass the material to the relevant Goal.
- In a Goal session, use request_output only on a directly user-initiated turn or a recovery turn explicitly bound by the host to the user's request. An addition during execution does not change the initiator. For a background receipt, including continuation of a user-requested task, use goals_notify to give Main the new result, full report path and outstanding delivery obligation. Use wake: now when the user is explicitly waiting. Main verifies and delivers it.

Link the receipt file if it is the only result file. Deliver the result itself. Updating an index or reporting tool availability is insufficient. For background delegations, follow existing notification agreements and have the Goal report to Main through goals_notify. Check prior delivery to avoid duplicating a native message. The result grants no new authority. Report failures and cancellations accurately, without automatically rerunning work. Never resume work the user cancelled. Keep outstanding work in scope.

request_output accepted or deferred does not establish delivery. For Main's background candidates, the reviewer and host rules decide whether to notify. Check the hidden receipt in the originating session. Do not resubmit an unknown outcome.
</system-reminder>
