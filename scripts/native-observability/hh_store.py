"""Read hi harness ownership/session metadata, never login credentials or message bodies.

The caller must supply the dataRoot of an already identified local hi harness process.
This is local-storage evidence, not an authenticated HTTP identity.
"""
from pathlib import Path
import sqlite3


_SESSION_FIELDS = ('sessionId', 'nativeSessionId', 'kind', 'profileId', 'createdAt', 'endedAt')


def _read_metadata(connection):
    tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if 'records' not in tables:
        raise ValueError('hi harness metadata requires records table')
    columns = {row[1] for row in connection.execute('PRAGMA table_info(records)')}
    if not {'tenant', 'account', 'agent', 'collection', 'id', 'value'} <= columns:
        raise ValueError('Unsupported legacy hi harness records schema; no ownership guessing')
    accounts = {}

    def account(tenant, owner):
        return accounts.setdefault((tenant, owner), {'tenantId': tenant, 'accountId': owner, 'agents': {}})

    def agent(tenant, owner, identity):
        return account(tenant, owner)['agents'].setdefault(identity, {'agentId': identity, 'name': identity, 'conversations': []})

    # Project only public identity metadata; never select accounts.* or account_sessions.
    if 'accounts' in tables:
        for tenant, owner in connection.execute('SELECT tenant_id, account_id FROM accounts'):
            account(tenant, owner)
    if 'account_profiles' in tables:
        for tenant, owner, name in connection.execute('SELECT tenant_id, account_id, display_name FROM account_profiles'):
            account(tenant, owner)['displayName'] = name
    for tenant, owner, identity, name in connection.execute("""
        SELECT r.tenant,r.account,json_extract(a.value,'$.agentId'),
          coalesce(json_extract(a.value,'$.nameOverride'),json_extract(a.value,'$.name'))
        FROM records r,json_each(r.value,'$.agents') a
        WHERE r.collection='agent_directory_v1' AND r.id='directory'
    """):
        if identity:
            entry = agent(tenant, owner, identity)
            if name:
                entry['name'] = name
    # A committed migration makes the individual conversation views authoritative for its scope.
    conversations = {}
    for row in connection.execute("""
        WITH views(tenant,account,agent,value) AS (
          SELECT tenant,account,agent,value FROM records WHERE collection='conversation-views'
          UNION ALL
          SELECT r.tenant,r.account,r.agent,c.value
          FROM records r,json_each(r.value,'$.conversations') c
          WHERE r.collection='conversation_state_v1' AND r.id='main'
            AND NOT EXISTS (
              SELECT 1 FROM records h WHERE h.tenant=r.tenant AND h.account=r.account
                AND h.agent=r.agent AND h.collection='conversation-control' AND h.id='main'
            )
        )
        SELECT tenant,account,agent,
          json_extract(value,'$.conversationId'),json_extract(value,'$.title'),
          coalesce(json_extract(value,'$.purpose'),'main'),
          json_extract(value,'$.goalId'),json_extract(value,'$.createdAt') FROM views
    """):
        tenant, owner, identity, cid, title, purpose, goal, created = row
        if not cid:
            continue
        entry = {'conversationId': cid, 'title': title, 'purpose': purpose, 'goalId': goal,
                 'createdAt': created, 'nativeSessions': []}
        conversations[(tenant, owner, identity, cid)] = entry
        agent(tenant, owner, identity)['conversations'].append(entry)
    fields = ','.join("json_extract(s.value,'$." + field + "')" for field in _SESSION_FIELDS)
    for row in connection.execute("""
        SELECT r.tenant,r.account,r.agent,r.id,""" + fields + """
        FROM records r,json_each(r.value) s
        WHERE r.collection='conversation-runtime-sessions'
    """):
        conversation = conversations.get(tuple(row[:4]))
        if conversation:
            session = dict(zip(_SESSION_FIELDS, row[4:]))
            if session['nativeSessionId']:
                conversation['nativeSessions'].append(session)
    # Older/recovered records may retain exact bindings only in run details.
    # Select session metadata only, not run trigger, input, tool output or transcript.
    fields = ','.join("json_extract(value,'$.session." + field + "')" for field in _SESSION_FIELDS)
    for row in connection.execute("""
        SELECT tenant,account,agent,json_extract(value,'$.run.conversationId'),""" + fields + """
        FROM records WHERE collection='conversation-run-details'
          AND json_extract(value,'$.session.nativeSessionId') IS NOT NULL
    """):
        conversation = conversations.get(tuple(row[:4]))
        if conversation:
            session = dict(zip(_SESSION_FIELDS, row[4:]))
            if not any(s['nativeSessionId'] == session['nativeSessionId'] for s in conversation['nativeSessions']):
                session['evidence'] = 'conversation-run-details'
                conversation['nativeSessions'].append(session)
    result = []
    for entry in accounts.values():
        entry['agents'] = sorted(entry['agents'].values(), key=lambda x: x['agentId'])
        for item in entry['agents']:
            item['conversations'].sort(key=lambda x: (x['purpose'] != 'main', x['createdAt'] or '', x['conversationId']))
        result.append(entry)
    return sorted(result, key=lambda x: (x['tenantId'], x['accountId']))


def discover_store(data_root):
    """Return nested accounts/agents/conversations/nativeSessions, with explicit evidence boundary."""
    root = Path(data_root).expanduser().resolve()
    database = root / 'db' / 'pa.sqlite'
    result = {'source': 'local-storage-metadata', 'authenticated': False,
              'dataRoot': str(root), 'databasePath': str(database), 'available': False,
              'accounts': [], 'warnings': [],
              'boundary': '本地存储账号/Agent，不代表当前桌面登录身份；仅含会话与原生线程关联元数据。'}
    if not database.is_file():
        result['warnings'].append('未找到已确认 dataRoot 的 db/pa.sqlite；未尝试其他数据库。')
        return result
    connection = None
    try:
        connection = sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=2)
        connection.execute('PRAGMA query_only=ON')
        connection.execute('BEGIN')
        result['accounts'] = _read_metadata(connection)
        result['available'] = True
    except sqlite3.OperationalError as error:
        if 'locked' in str(error).lower() or 'busy' in str(error).lower():
            result['warnings'].append('hi harness 数据库正在独占/忙碌，无法读取一致的元数据；未停止 hi harness，也未使用 immutable/nolock 忽略 WAL。')
        else:
            result['warnings'].append('hi harness 只读元数据暂不可读：'+str(error))
    except ValueError as error:
        result['warnings'].append(str(error))
    finally:
        if connection:
            connection.close()
    return result
