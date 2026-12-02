export const followupDraftsMigration = {
  version: 34,
  name: 'followup-drafts',
  sql: `CREATE INDEX records_followup_conversation ON records (
    tenant, account, agent, json_extract(value,'$.owner'), json_extract(value,'$.conversationId'), json_extract(value,'$.state'), id
  ) WHERE collection='goal-followups';
  CREATE INDEX records_followup_status ON records (
    tenant, account, agent, id, json_extract(value,'$.owner'), json_extract(value,'$.pluginId'),
    json_extract(value,'$.ideaId'), json_extract(value,'$.state'), json_extract(value,'$.goalId')
  ) WHERE collection='goal-followups';`,
} as const;
