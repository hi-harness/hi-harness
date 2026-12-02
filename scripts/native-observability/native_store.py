"""Read selected Codex storage without opening authentication or modifying databases."""
from contextlib import contextmanager
import json
import re
import sqlite3
from pathlib import Path

MAX_BYTES = 64 * 1024 * 1024
MAX_RECORD = 8 * 1024 * 1024
PRIVATE_TYPES = {"reasoning", "agent_reasoning", "reasoningSummary", "reasoning_summary"}
SECRET_KEYS = re.compile(r"^(?:authorization|cookie|set-cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|password|client_secret|encrypted_content)$", re.I)


def scrub(value):
    if isinstance(value, dict):
        if isinstance(value.get("type"), str) and value["type"] in PRIVATE_TYPES:
            return {"type": "omitted_private_reasoning"}
        return {str(k): ("[REDACTED]" if SECRET_KEYS.match(str(k)) else scrub(v)) for k, v in value.items() if str(k) not in {"reasoning", "reasoning_content"}}
    if isinstance(value, list):
        return [scrub(v) for v in value if not (isinstance(v, dict) and isinstance(v.get("type"), str) and v["type"] in PRIVATE_TYPES)]
    if isinstance(value, str):
        value = re.sub(r"(?i)\bBearer\s+[A-Za-z0-9._~+/-]+=*", "Bearer [REDACTED]", value)
        value = re.sub(r"\bsk-[A-Za-z0-9_-]{16,}", "[REDACTED_API_KEY]", value)
        value = re.sub(r'(?i)((?:access_token|refresh_token|api_key|authorization|password)[\s"\x27:=]+)([^\s,"\x27}]+)', r'\1[REDACTED]', value)
        value = re.sub(r"data:image/[^;]+;base64,[A-Za-z0-9+/=]+", "[IMAGE_DATA_OMITTED]", value)
        return value
    return value


@contextmanager
def connect_readonly(path):
    path = Path(path).expanduser().resolve(strict=True)
    connection = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=2)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA query_only=ON")
    try:
        yield connection
    finally:
        connection.close()


def latest_db(home, stem):
    files = [p for p in Path(home).glob(stem + "_*.sqlite") if re.fullmatch(re.escape(stem) + r"_\d+\.sqlite", p.name)]
    return max(files, key=lambda p: int(p.stem.rsplit("_", 1)[1])) if files else None


def catalog(home, limit=100):
    db = latest_db(home, "state")
    if not db:
        return {"threads": [], "warning": "未找到 state_<N>.sqlite；可直接指定一个 JSONL 文件。"}
    with connect_readonly(db) as connection:
        columns = {r[1] for r in connection.execute("PRAGMA table_info(threads)")}
        required = {"id", "rollout_path", "cwd", "updated_at"}
        if not required <= columns:
            raise ValueError("不支持此 Codex threads schema")
        names = [k for k in ["id", "title", "name", "cwd", "updated_at", "history_mode", "model", "thread_source", "cli_version"] if k in columns]
        rows = connection.execute("SELECT " + ",".join(names) + " FROM threads ORDER BY updated_at DESC LIMIT ?", (limit,)).fetchall()
    return {"threads": scrub([dict(r) for r in rows]), "source": str(db), "bodyRead": False}


def read_jsonl(path):
    path = Path(path)
    if path.stat().st_size > MAX_BYTES:
        raise ValueError("文件超过 64 MiB，请选择较小的单会话导出。")
    entries, malformed = [], 0
    with path.open("rb") as source:
        while True:
            line = source.readline(MAX_RECORD + 1)
            if not line:
                break
            if len(line) > MAX_RECORD:
                raise ValueError("JSONL 单行超过 8 MiB；未静默丢弃。")
            if not line.strip():
                continue
            try:
                entry = json.loads(line)
            except (json.JSONDecodeError, UnicodeDecodeError):
                malformed += 1
                continue
            if isinstance(entry, dict):
                p = entry.get("payload")
                if entry.get("type") in PRIVATE_TYPES or (isinstance(p, dict) and p.get("type") in PRIVATE_TYPES):
                    continue
                entries.append(scrub(entry))
    return entries, malformed


def rollout_metadata(path):
    """For paginated storage, read only a bounded header for base instructions."""
    path = Path(path)
    if not path.is_file():
        return None
    with path.open("rb") as source:
        for _ in range(30):
            line = source.readline(MAX_RECORD + 1)
            if not line:
                break
            if len(line) > MAX_RECORD:
                raise ValueError("原生 rollout 头部超出读取上限")
            entry = json.loads(line)
            if entry.get("type") == "session_meta":
                return scrub(entry.get("payload", {}))
    return None


def rollout_catalog(home, limit=500):
    """Bounded metadata-only fallback when a live SQLite reader cannot open WAL."""
    root = Path(home).expanduser().resolve() / 'sessions'
    rows = []
    for index, path in enumerate(root.glob('*/*/*/rollout-*.jsonl')):
        if index >= limit:
            raise ValueError('原生日志候选超过 500 个，请恢复数据库读取或显式选择单个日志。')
        if not path.resolve().is_relative_to(root):
            continue
        # session_meta is the first record; never scan conversation bodies here.
        with path.open('rb') as source:
            line = source.readline(MAX_RECORD + 1)
        if len(line) > MAX_RECORD:
            raise ValueError('原生日志头部超过 8 MiB')
        record = json.loads(line)
        meta = record.get('payload', {})
        if record.get('type') == 'session_meta' and meta.get('id') and meta.get('cwd'):
            rows.append({'id': meta['id'], 'cwd': meta['cwd'], 'rollout_path': str(path),
                         'created_at': record.get('timestamp'), 'updated_at': path.stat().st_mtime})
    return rows


def read_rollout_thread(home, thread_id, offset=0, limit=1000):
    matches = [r for r in rollout_catalog(home) if r['id'] == thread_id]
    if len(matches) != 1:
        raise ValueError('没有唯一匹配的原生日志；未猜测其他线程。')
    metadata = matches[0]
    path = Path(metadata['rollout_path'])
    entries, malformed = read_jsonl(path)
    visible = [r for r in entries if r.get('type') != 'session_meta']
    total = len(visible)
    start = max(0, total-limit) if offset is None else offset
    return {'format': 'codex-rollout-fallback', 'metadata': metadata,
            'header': rollout_metadata(path), 'tools': [], 'records': visible[start:start+limit],
            'source': str(path), 'page': {'offset': start, 'limit': limit, 'total': total,
                'nextOffset': start+limit if start+limit < total else None},
            'warnings': ['Codex 数据库暂不可读，已按精确线程 ID 读取原生日志；工具定义和数据库专属信息可能缺失。',
                         *([f'{malformed} 行 JSON 无法解析'] if malformed else [])]}


def usage_records(path, thread_id, turns, session_id=None):
    """Selected rollout only. Never exports other payload types or reasoning text."""
    path = Path(path)
    if not path.is_file(): return [], []
    if path.stat().st_size > MAX_BYTES:
        return [], ["所选rollout超过64MiB，未读取响应级usage记录。"]
    result, models = [], {}
    with path.open("rb") as source:
        for line in source:
            if len(line) > MAX_RECORD: return result, ["rollout存在超过8MiB的单行，响应记录读取未完成。"]
            try: record = json.loads(line)
            except (json.JSONDecodeError, UnicodeDecodeError): continue
            if record.get("type") == "turn_context":
                context = record.get("payload", {})
                if context.get("turn_id") and context.get("model"): models[context["turn_id"]] = context["model"]
                continue
            if record.get("type") != "token_usage_record": continue
            payload = record.get("payload", {})
            if payload.get("thread_id") == thread_id and payload.get("turn_id") in turns and session_id and payload.get("session_id") == session_id:
                record["storageSource"] = str(path)
                if payload.get("turn_id") in models: record["contextModel"] = models[payload["turn_id"]]
                result.append(scrub(record))
    return result, []


def read_native_thread(home, thread_id, offset=0, limit=1000):
    """Export only one selected thread. It never copies either source SQLite DB."""
    if not isinstance(thread_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", thread_id):
        raise ValueError("无效 thread ID")
    home = Path(home).expanduser().resolve(strict=True)
    db = latest_db(home, "state")
    if not db:
        raise ValueError("未找到 Codex state DB")
    try:
        with connect_readonly(db) as connection:
            row = connection.execute("SELECT * FROM threads WHERE id=?", (thread_id,)).fetchone()
            if row is None:
                raise ValueError("该 thread ID 不存在")
            metadata = {key: row[key] for key in ["id", "title", "name", "cwd", "model", "cli_version", "history_mode", "rollout_path"] if key in row.keys()}
            tools = [dict(r) for r in connection.execute("SELECT name,description,input_schema FROM thread_dynamic_tools WHERE thread_id=? ORDER BY position", (thread_id,))]
        # A state DB may reference files outside home; do not read such files implicitly.
        rollout = Path(metadata["rollout_path"]).expanduser().resolve()
        within_home = rollout.is_relative_to(home)
        header = rollout_metadata(rollout) if within_home else None
        history_db = latest_db(home, "thread_history")
        if metadata.get("history_mode") != "paginated" or not history_db:
            if not within_home:
                raise ValueError("rollout 位于 Codex home 之外，请显式选择文件路径")
            entries, malformed = read_jsonl(rollout)
            return {"format": "codex-jsonl", "metadata": scrub(metadata), "header": header, "tools": scrub(tools), "records": entries, "warnings": ([f"{malformed} 行 JSON 无法解析"] if malformed else []), "source": str(rollout)}
        with connect_readonly(history_db) as connection:
            tables = {r[0] for r in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if not {"thread_items", "thread_turns"} <= tables:
                raise ValueError("不支持此 Codex thread history schema")
            total = connection.execute("SELECT count(*) FROM thread_items WHERE thread_id=? AND item_type != 'reasoning'", (thread_id,)).fetchone()[0]
            if offset is None:
                offset = max(0, total-limit)
            rows = connection.execute("SELECT turn_id,item_id,rollout_ordinal,created_at_ms,item_type,item_json FROM thread_items WHERE thread_id=? AND item_type != 'reasoning' ORDER BY rollout_ordinal,item_id LIMIT ? OFFSET ?", (thread_id, limit, offset)).fetchall()
            turns = [dict(r) for r in connection.execute("SELECT turn_id,status,started_at,completed_at,duration_ms FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal", (thread_id,))]
        records, size = [], 0
        for r in rows:
            size += len(r["item_json"].encode())
            if size > MAX_BYTES:
                raise ValueError("本页记录超过 64 MiB，请减小 limit")
            item = json.loads(r["item_json"])
            if isinstance(item, dict) and item.get("type") in PRIVATE_TYPES:
                continue
            records.append({"type": "native_item", "turn_id": r["turn_id"], "item_id": r["item_id"], "ordinal": r["rollout_ordinal"], "timestamp": r["created_at_ms"], "payload": scrub(item)})
        usage, usage_warnings = usage_records(rollout, thread_id, {r["turn_id"] for r in records}, (header or {}).get("session_id") if (header or {}).get("id") == thread_id else None) if within_home else ([], [])
        records.extend(usage)
        return {"format": "codex-sqlite-paginated", "metadata": scrub(metadata), "header": header, "tools": scrub(tools), "turns": scrub(turns), "records": records, "page": {"offset": offset, "limit": limit, "total": total, "nextOffset": offset + len(rows) if offset + len(rows) < total else None}, "source": str(history_db), "warnings": ["分页原生展示历史，不等同于完整出站 LLM 请求；未包含私有推理。", *usage_warnings]}
    except sqlite3.OperationalError:
        return read_rollout_thread(home, thread_id, offset, limit)
