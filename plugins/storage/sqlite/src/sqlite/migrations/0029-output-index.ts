// Keep output indexes separate from the mixed records table. Upgrade only an active scope.
const columns =
  'tenant,account,agent,id,principal,fingerprint,run,merged,status,item,created,reserved,text,outstanding';
function projection(prefix: string) {
  const field = (path: string) => `json_extract(${prefix}value,'$.${path}')`;
  return [
    `${prefix}tenant`,
    `${prefix}account`,
    `${prefix}agent`,
    `${prefix}id`,
    ...['principalId', 'fingerprint', 'origin.runId', 'mergedInto', 'status'].map(field),
    `coalesce(${field('input.itemRef.type')} || ':' || ${field('input.itemRef.id')}, 'conversation:' || ${field('origin.conversationId')})`,
    field('createdAt'),
    field('reservedAt'),
    `${field('input.content.type')}='text'`,
    `(${field('notifiedVersion')}<${field('version')} OR (${field('mergedInto')} IS NULL AND ${field('status')} IN ('accepted','reviewing','deferred','unknown_outcome')))`,
  ].join(',');
}
export const seedOutputIndex = `INSERT OR IGNORE INTO output_index (${columns}) SELECT ${projection('')}
  FROM records WHERE tenant=? AND account=? AND agent=? AND collection='output-requests'`;
export const outputIndexMigration = {
  version: 29,
  name: 'output-index',
  sql: `CREATE TABLE IF NOT EXISTS output_index(tenant TEXT,account TEXT,agent TEXT,id TEXT,principal TEXT,fingerprint TEXT,run TEXT,merged TEXT,status TEXT,item TEXT,created TEXT,reserved TEXT,text INTEGER,outstanding INTEGER, PRIMARY KEY(tenant,account,agent,id)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS output_index_scopes(tenant TEXT,account TEXT,agent TEXT,PRIMARY KEY(tenant,account,agent)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS output_duplicate ON output_index(tenant,account,agent,principal,fingerprint,run) WHERE merged IS NULL;
    CREATE INDEX IF NOT EXISTS output_resume ON output_index(tenant,account,agent,principal,id) WHERE outstanding=1;
    CREATE INDEX IF NOT EXISTS output_children ON output_index(tenant,account,agent,principal,merged) WHERE merged IS NOT NULL;
    CREATE INDEX IF NOT EXISTS output_history ON output_index(tenant,account,agent,principal,item,created DESC) WHERE status='written' AND merged IS NULL;
    CREATE INDEX IF NOT EXISTS output_attention ON output_index(tenant,account,agent,principal,created DESC) WHERE status='written' AND text=1 AND merged IS NULL;
    CREATE INDEX IF NOT EXISTS output_reservations ON output_index(tenant,account,agent,principal,reserved DESC) WHERE reserved IS NOT NULL;
    ${['INSERT', 'UPDATE OF value']
      .map(
        (
          op,
          i,
        ) => `CREATE TRIGGER IF NOT EXISTS output_put_${i} AFTER ${op} ON records WHEN NEW.collection='output-requests'
        BEGIN INSERT INTO output_index (${columns}) VALUES (${projection('NEW.')}) ON CONFLICT(tenant,account,agent,id) DO UPDATE SET ${columns
          .split(',')
          .slice(4)
          .map((name) => name + '=excluded.' + name)
          .join(',')}; END;`,
      )
      .join('\n')}
    CREATE TRIGGER IF NOT EXISTS output_remove AFTER DELETE ON records WHEN OLD.collection='output-requests'
      BEGIN DELETE FROM output_index WHERE tenant=OLD.tenant AND account=OLD.account AND agent=OLD.agent AND id=OLD.id; END;`,
} as const;
