const indexes = {
  records_chat_main_view: `(tenant,account,agent)
      WHERE collection='conversation-views' AND coalesce(json_extract(value,'$.purpose'),'main') NOT IN ('goal','history')`,
  records_chat_goal_view: `(tenant,account,agent,json_extract(value,'$.goalId'))
      WHERE collection='conversation-views' AND json_extract(value,'$.goalId') IS NOT NULL`,
  records_chat_history_view: `(tenant,account,agent,json_extract(value,'$.historySession.profileId'),json_extract(value,'$.historySession.nativeSessionId'))
      WHERE collection='conversation-views' AND json_extract(value,'$.purpose')='history'`,
  records_chat_message_order: `(tenant,account,agent)
      WHERE collection='conversation-messages'`,
  records_chat_message_seq: `(tenant,account,agent,json_extract(value,'$.conversationId'),json_extract(value,'$.seq'),json_extract(value,'$.messageId'))
      WHERE collection='conversation-messages'`,
  records_chat_message_id: `(tenant,account,agent,json_extract(value,'$.messageId'),json_extract(value,'$.conversationId'),json_extract(value,'$.seq'))
      WHERE collection='conversation-messages'`,
  records_chat_message_time: `(tenant,account,agent,CASE WHEN json_extract(value,'$.createdAt') GLOB '[0-9]*' THEN julianday(json_extract(value,'$.createdAt')) END)
      WHERE collection='conversation-messages'`,
  records_chat_message_source: `(tenant,account,agent,json_extract(value,'$.sourceRef'))
      WHERE collection='conversation-messages' AND json_extract(value,'$.sourceRef') IS NOT NULL`,
  records_chat_message_steering: `(tenant,account,agent,json_extract(value,'$.steering.runId'))
      WHERE collection='conversation-messages' AND json_extract(value,'$.steering.runId') IS NOT NULL`,
  records_chat_message_request: `(tenant,account,agent,json_extract(value,'$.userInputRequest.runId'),json_extract(value,'$.userInputRequest.requestId'))
      WHERE collection='conversation-messages' AND json_extract(value,'$.userInputRequest.runId') IS NOT NULL`,
  records_chat_message_reply: `(tenant,account,agent,json_extract(value,'$.userInputReply.runId'),json_extract(value,'$.userInputReply.requestId'))
      WHERE collection='conversation-messages' AND json_extract(value,'$.userInputReply.runId') IS NOT NULL`,
  records_chat_message_human_time: `(tenant,account,agent,json_extract(value,'$.createdAt'))
      WHERE collection='conversation-messages' AND json_extract(value,'$.role')='user' AND json_extract(value,'$.origin') IS NULL`,
  records_chat_message_decision: `(tenant,account,agent,json_extract(value,'$.conversationId'),json_extract(value,'$.seq'))
      WHERE collection='conversation-messages' AND (json_extract(value,'$.role')<>'system'
        OR json_extract(value,'$.sourceRef') GLOB 'goal:*' OR json_extract(value,'$.sourceRef') GLOB 'speak:*')`,
  records_chat_message_card_response: `(tenant,account,agent,json_extract(value,'$.conversationId'))
      WHERE collection='conversation-messages' AND json_extract(value,'$.cardResponse') IS NOT NULL`,
  records_chat_work_conversation: `(tenant,account,agent,json_extract(value,'$.view.conversationId')) WHERE collection='conversation-work'`,
  records_chat_work_unfinished: `(tenant,account,agent,json_extract(value,'$.view.conversationId'))
      WHERE collection='conversation-work' AND json_extract(value,'$.phase')<>'settled'`,
  records_chat_work_nonterminal: `(tenant,account,agent,json_extract(value,'$.view.conversationId')) WHERE collection='conversation-work'
      AND json_extract(value,'$.view.state') NOT IN ('succeeded','failed','cancelled')`,
  records_chat_work_history_exceptions: `(tenant,account,agent,json_extract(value,'$.view.conversationId'))
      WHERE collection='conversation-work' AND (json_extract(value,'$.background') IS NOT NULL
        OR json_extract(value,'$.outcomeUnconfirmed')=1 OR json_extract(value,'$.phase')<>'settled'
        OR json_extract(value,'$.view.state')='cancelled')`,
  records_chat_work_message: `(tenant,account,agent,json_extract(value,'$.view.messageId')) WHERE collection='conversation-work'`,
  records_chat_work_run: `(tenant,account,agent,json_extract(value,'$.view.runId'),json_extract(value,'$.view.conversationId'))
      WHERE collection='conversation-work' AND json_extract(value,'$.view.runId') IS NOT NULL`,
  records_chat_work_client: `(tenant,account,agent,json_extract(value,'$.view.conversationId'),json_extract(value,'$.clientMessageId'))
      WHERE collection='conversation-work'`,
  records_chat_work_time: `(tenant,account,agent,CASE WHEN json_extract(value,'$.view.updatedAt') GLOB '[0-9]*' THEN julianday(json_extract(value,'$.view.updatedAt')) END) WHERE collection='conversation-work'`,
  records_chat_delivery_message: `(tenant,account,agent,json_extract(value,'$.messageId')) WHERE collection='conversation-deliveries'`,
  records_chat_runs_conversation: `(tenant,account,agent,json_extract(value,'$'),id) WHERE collection='conversation-run-index'`,
} as const;

const indexDefinitions = Object.entries(indexes).map(([name, columns]) => ({
  name,
  sql: `CREATE INDEX IF NOT EXISTS ${name} ON records ${columns};`,
}));

export const conversationRowsMigration = {
  version: 27,
  name: 'conversation-rows',
  indexes: indexDefinitions,
  sql: indexDefinitions.map(({ sql }) => sql).join('\n'),
} as const;
