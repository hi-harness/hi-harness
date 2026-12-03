<system-reminder>
The host started this final recovery turn for the original user request. The preceding turn ended normally without a successful request_output reply.

Original user messages:
{{user_messages}}

Available results from the preceding turn:
{{result}}

Answer the original question using those results. Prefer request_output. For a Goal recovery turn, the host verifies eligibility against the original user request. Do not repeat completed actions or invent facts, completion or timing.

After a successful request_output, finish silently or with a brief closing. If it still fails to deliver a reply, put the full answer in the final text. The host displays it for this recovery turn only. No further recovery reminder will follow.
</system-reminder>
