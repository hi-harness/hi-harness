"""Non-authoritative hi harness workspace -> Codex metadata candidates; never reads history."""
import hashlib
import json
import os
import sqlite3
from pathlib import Path
from native_store import latest_db, connect_readonly, rollout_catalog


def _path(value, base):
    path = Path(value).expanduser()
    return (path if path.is_absolute() else base / path).resolve()


def _aliases(path):
    value = str(path)
    values = {value}
    if value.startswith(('/private/tmp/', '/private/var/')):
        values.add(value[len('/private'):])
    return values


def discover_workspace_store(binding_public):
    result = {'source': 'workspace-association', 'authenticated': False, 'authoritative': False,
              'available': False, 'accounts': [], 'warnings': [], 'bodyRead': False,
              'boundary': '按已确认 hi harness 工作目录关联的候选线程；不是业务数据库映射，账号和 Agent 身份未核验。'}
    cwd_value = binding_public.get('worktree')
    if not cwd_value or not binding_public.get('dataRoot'):
        result['warnings'].append('缺少已确认进程 cwd/dataRoot，未猜测工作目录。')
        return result
    cwd = Path(cwd_value).expanduser().resolve()
    data_root = Path(binding_public['dataRoot']).expanduser().resolve()
    config = {}
    config_path = cwd / 'hh.json'
    try:
        if not config_path.is_file():
            candidate = data_root.parent / 'hh.json'
            if candidate.is_file():
                candidate_config = json.loads(candidate.read_text())
                declared = candidate_config.get('storage', {}).get('dataRoot')
                if declared and _path(declared, candidate.parent) == data_root:
                    config_path = candidate
        if config_path.is_file():
            config = json.loads(config_path.read_text())
        config_base = config_path.parent
        workspace = _path(config.get('agent', {}).get('config', {}).get('workspaceRoot', '.runtime/agents'), config_base)
        goals = data_root / 'goals'
        profiles_path = _path(config.get('runtimeConfigPath', 'runtime-profiles.json'), config_base)
        profiles = json.loads(profiles_path.read_text()).get('profiles', []) if profiles_path.is_file() else []
    except (OSError, ValueError, TypeError) as error:
        result['warnings'].append('hi harness 路径配置无法解析：' + type(error).__name__)
        return result
    homes = {Path.home() / '.codex'}
    shared = set()
    for profile in profiles:
        if profile.get('kind') != 'codex':
            continue
        if profile.get('codexHome'):
            homes.add(_path(profile['codexHome'], profiles_path.parent))
        if profile.get('cwd'):
            shared.add(_path(profile['cwd'], profiles_path.parent))
    prefixes = sorted({os.path.join(s, '') for root in (workspace, goals) for s in _aliases(root)})
    exact = sorted({s for root in shared for s in _aliases(root)})
    clauses = ['substr(cwd,1,length(?))=?' for _ in prefixes] + ['cwd=?' for _ in exact]
    arguments = [v for prefix in prefixes for v in (prefix, prefix)] + exact
    groups = {}
    examined = 0
    readable = False
    def add_row(row, home):
        nonlocal examined
        if examined >= 500:
            result['warnings'].append('候选 metadata 最多检查 500 条；结果已截断，不代表全部线程。')
            return
        examined += 1
        item = dict(row)
        location = Path(item['cwd']).expanduser().resolve()
        purpose, group, title = None, None, None
        if location.is_relative_to(workspace):
            parts = location.relative_to(workspace).parts
            if len(parts) == 2 and parts[1] == 'main':
                purpose, group, title = 'main', 'instance-workspaces', 'Main · 工作目录候选'
        if location.is_relative_to(goals):
            parts = location.relative_to(goals).parts
            if len(parts) == 1:
                purpose, group, title = 'goal', 'instance-workspaces', 'Goal · ' + parts[0]
                goal_file = location / 'goal.md'
                if goal_file.is_file():
                    with goal_file.open('rb') as source:
                        snippet = source.read(4096).decode('utf-8', errors='replace')
                    title = next((line[2:].strip() for line in snippet.splitlines() if line.startswith('# ')), title)
        if purpose is None and location in shared:
            purpose, group, title = 'unknown', 'legacy-shared', '共享工作目录 · 会话类型未知'
        if purpose is None:
            return
        key = str(location)
        entry = groups.setdefault(key, {'conversationId': 'workspace:' + hashlib.sha256(key.encode()).hexdigest()[:24],
            'title': title, 'purpose': purpose, 'goalId': location.name if purpose == 'goal' else None,
            'cwd': key, 'source': 'workspace-association', 'authoritative': False,
            'agentDirectory': group, 'nativeSessions': []})
        entry['nativeSessions'].append({'sessionId': item['id'], 'nativeSessionId': item['id'], 'kind': 'codex',
            'codexHome': str(home.resolve()), 'createdAt': item.get('created_at'), 'updatedAt': item.get('updated_at'),
            'cliVersion': item.get('cli_version')})
    for home in sorted(homes):
        database = latest_db(home, 'state')
        if not database:
            result['warnings'].append('未找到 Codex state metadata：' + str(home))
            continue
        try:
            with connect_readonly(database) as connection:
                columns = {row[1] for row in connection.execute('PRAGMA table_info(threads)')}
                if not {'id', 'cwd'} <= columns:
                    result['warnings'].append('不支持的 Codex threads schema：' + str(database))
                    continue
                names = [x for x in ('id', 'cwd', 'title', 'created_at', 'updated_at', 'cli_version') if x in columns]
                order = ' ORDER BY updated_at DESC' if 'updated_at' in columns else ' ORDER BY id'
                rows = connection.execute('SELECT ' + ','.join(names) + ' FROM threads WHERE (' + ' OR '.join(clauses) + ')' + order + ' LIMIT ?', (*arguments, 501 - examined)).fetchall()
                readable = True
                for row in rows:
                    add_row(row, home)
        except (sqlite3.Error, OSError) as error:
            result['warnings'].append('Codex metadata 不可读：' + str(database) + ' (' + type(error).__name__ + ')；改读原生日志头部。')
            for row in rollout_catalog(home):
                add_row(row, home)
            readable = True
        if examined >= 500:
            break
    agents = {}
    for entry in groups.values():
        key = entry.pop('agentDirectory')
        agent = agents.setdefault(key, {'agentId': key, 'name': '当前实例的工作目录（账号归属未核验）' if key == 'instance-workspaces' else '工作目录 · ' + key, 'conversations': []})
        entry['nativeSessions'].sort(key=lambda x: (x.get('updatedAt') or 0, x['nativeSessionId']))
        agent['conversations'].append(entry)
    result['available'] = readable
    result['examinedRows'] = examined
    if agents:
        result['accounts'] = [{'tenantId': 'workspace-unverified', 'accountId': '未核验账号（按工作目录关联）',
                               'agents': sorted(agents.values(), key=lambda x: x['agentId'])}]
    elif readable:
        result['warnings'].append('Codex metadata 可读，但没有符合精确工作目录形状的候选；不代表 hi harness 没有会话。')
    return result
