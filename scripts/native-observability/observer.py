#!/usr/bin/env python3
"""Local-only selected Codex session inspector. No package installation required."""
import argparse
import difflib
import sqlite3
import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from live import Discovery
from native_store import MAX_BYTES, catalog, connect_readonly, read_jsonl, read_native_thread, scrub
from vendor.codex_transcript_viewer.parser import extract_conversation
from vendor.codex_transcript_viewer.html_builder import build_html
from vendor.codex_transcript_viewer.session_tree import SessionTree

BASE = Path(__file__).resolve().parent
UPSTREAM = {"name": "QuarterNomad/codex-session-viewer", "commit": "95357e90fefd041dfd5829f1dd802db516a337d0", "license": "MIT", "url": "https://github.com/QuarterNomad/codex-session-viewer"}
PRIVATE_TYPES = {"reasoning", "agent_reasoning", "reasoningSummary", "omitted_private_reasoning"}


def text_content(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(text_content(x) for x in value)
    if isinstance(value, dict):
        if isinstance(value.get("type"), str) and value["type"] in PRIVATE_TYPES:
            return ""
        for key in ("text", "input_text", "output_text"):
            if isinstance(value.get(key), str):
                return value[key]
        if value.get("type") in ("image", "input_image", "localImage"):
            return "[图像数据未展开]"
        return json.dumps(value, ensure_ascii=False, indent=2)
    return "" if value is None else str(value)


def native_event(item, timestamp=None, turn_id=None):
    kind = item.get("type", "unknown")
    if kind in PRIVATE_TYPES:
        return None
    output = {"kind": kind, "timestamp": timestamp, "turnId": turn_id, "text": "", "raw": item, "evidence": "native-record"}
    if kind in ("message", "userMessage", "agentMessage"):
        output["kind"] = item.get("role") or ("user" if kind == "userMessage" else "assistant")
        output["text"] = text_content(item.get("content", item.get("text", "")))
    elif kind in ("function_call", "custom_tool_call"):
        output.update(kind="tool_call", name=item.get("name", ""), callId=item.get("call_id"), text=text_content(item.get("arguments", item.get("input", ""))))
    elif kind in ("function_call_output", "custom_tool_call_output"):
        output.update(kind="tool_result", callId=item.get("call_id"), text=text_content(item.get("output", "")))
    elif kind in ("dynamicToolCall", "mcpToolCall", "commandExecution", "webSearch", "fileChange"):
        output.update(kind="tool", name=item.get("tool", item.get("name", kind)), text=text_content(item))
    elif kind in ("contextCompaction", "compaction", "compacted"):
        output.update(kind="compaction", text=text_content(item))
    else:
        output["text"] = text_content(item)
    return output


def normalize_records(records, source):
    events, meta, turn_id, thread_id = [], {}, None, None
    turn_models = {}
    safe_legacy = [r for r in records if isinstance(r, dict) and isinstance(r.get("payload", {}), dict)]
    upstream_meta, upstream_events = extract_conversation(safe_legacy)
    if upstream_meta:
        meta = upstream_meta
    started = {(r.get("process"), r.get("id")): r.get("result", {}).get("thread", {}).get("id") for r in records if isinstance(r, dict) and r.get("kind") == "response" and r.get("method") in ("thread/start", "thread/resume", "thread/fork") and isinstance(r.get("result"), dict)}
    turn_responses = {(r.get("process"), r.get("id")): r.get("result", {}).get("turn", {}).get("id") for r in records if isinstance(r, dict) and r.get("kind") == "response" and r.get("method") == "turn/start" and isinstance(r.get("result"), dict)}
    for index, entry in enumerate(records):
        if not isinstance(entry, dict):
            continue
        event = None
        kind, payload = entry.get("type"), entry.get("payload", {})
        timestamp = entry.get("timestamp", entry.get("at"))
        if kind == "session_meta" and isinstance(payload, dict):
            meta = payload
            thread_id = payload.get("id", payload.get("session_id"))
            continue
        if kind == "token_usage_record" and isinstance(payload, dict) and isinstance(payload.get("response_id"), str) and payload["response_id"]:
            event = {"kind": "llm_response", "responseId": payload.get("response_id"), "threadId": payload.get("thread_id"), "turnId": payload.get("turn_id"), "text": text_content({"response_id": payload.get("response_id"), "model_from_turn_context": entry.get("contextModel") or turn_models.get(payload.get("turn_id")), "usage_this_response": payload.get("usage"), "turn_cumulative_reference_only": payload.get("turn_token_usage"), "thread_cumulative_reference_only": payload.get("thread_token_usage"), "boundary": "仅已记录响应的用量；完整请求、正文与工具的response级归属未采集，失败请求可能缺失。时间为记录时间，不是请求延迟。"}), "raw": entry, "evidence": "native-record"}
        elif kind == "turn_context" and isinstance(payload, dict):
            turn_id = payload.get("turn_id", turn_id)
            if payload.get("model"): turn_models[turn_id] = payload["model"]
            event = {"kind": "turn_context", "text": text_content(payload), "raw": entry, "turnId": turn_id}
        elif kind == "native_item" and isinstance(payload, dict):
            event = native_event(payload, timestamp, entry.get("turn_id"))
        elif kind == "response_item" and isinstance(payload, dict):
            event = native_event(payload, timestamp, turn_id)
            if event:
                event["raw"] = entry
        elif kind == "event_msg" and isinstance(payload, dict):
            ptype = payload.get("type")
            if ptype == "task_started":
                turn_id = payload.get("turn_id", turn_id)
            if ptype not in PRIVATE_TYPES:
                mapped = {"task_started": "turn_start", "task_complete": "turn_end", "user_message": "display_user", "agent_message": "display_assistant", "token_count": "usage", "context_compacted": "compaction"}.get(ptype, ptype or "event")
                event = {"kind": mapped, "text": text_content(payload.get("message", payload.get("last_agent_message", payload))), "raw": entry, "turnId": turn_id}
        elif kind in ("compacted", "contextCompaction"):
            event = {"kind": "compaction", "text": text_content(payload), "raw": entry, "turnId": turn_id}
        else:
            # Whitelisted app-server captures are stored by hi harness's evaluation recorder.
            frame = entry.get("message", entry.get("frame", entry))
            if not isinstance(frame, dict):
                continue
            method, params = frame.get("method"), frame.get("params", {})
            if entry.get("kind") == "response" and method in ("thread/start", "thread/resume", "thread/fork", "turn/start", "turn/steer"):
                continue
            if entry.get("kind") == "tool-result":
                call = next((r.get("params", {}) for r in records if r.get("kind") == "tool-call" and r.get("id") == entry.get("id") and r.get("process") == entry.get("process")), {})
                event = {"kind": "tool_result", "text": text_content(entry.get("result")), "raw": entry, "threadId": call.get("threadId"), "turnId": call.get("turnId"), "evidence": "native-protocol-record"}
            elif method in ("turn/started", "turn/completed"):
                event = {"kind": method, "text": text_content(params), "raw": entry, "threadId": params.get("threadId"), "turnId": params.get("turn", {}).get("id"), "evidence": "native-protocol-record"}
            elif method in ("thread/start", "thread/resume", "thread/fork"):
                event = {"kind": "system", "text": text_content(params.get("baseInstructions", params.get("developerInstructions", ""))), "raw": entry, "threadId": params.get("threadId") or started.get((entry.get("process"), entry.get("id"))), "evidence": "hh-wire-input"}
            elif method in ("turn/start", "turn/steer"):
                event = {"kind": "steer" if method == "turn/steer" else "user", "text": text_content(params.get("input", [])), "raw": entry, "threadId": params.get("threadId"), "turnId": params.get("expectedTurnId") or turn_responses.get((entry.get("process"), entry.get("id"))), "evidence": "hh-wire-input"}
            elif method == "item/completed":
                event = native_event(params.get("item", {}), timestamp, params.get("turnId"))
                if event:
                    event.update(raw=entry, threadId=params.get("threadId"))
            elif method == "item/tool/call":
                event = {"kind": "tool_call", "name": params.get("tool", params.get("name")), "text": text_content(params.get("arguments", params.get("input"))), "raw": entry, "threadId": params.get("threadId"), "turnId": params.get("turnId")}
            elif method == "thread/tokenUsage/updated":
                event = {"kind": "usage", "text": text_content(params.get("tokenUsage")), "raw": entry, "threadId": params.get("threadId"), "turnId": params.get("turnId")}
            elif isinstance(frame.get("pack", frame.get("context", frame)), dict):
                pack = frame.get("pack", frame.get("context", frame))
                if "instruction" in pack:
                    event = {"kind": "hh_compiled", "text": text_content(pack.get("instruction")), "continuation": pack.get("continuation"), "raw": entry, "conversationId": frame.get("conversationId", pack.get("owner", {}).get("conversationId")), "evidence": "hh-compiled-candidate"}
        if event:
            event.setdefault("timestamp", timestamp)
            event.setdefault("threadId", thread_id)
            event.setdefault("evidence", "native-record")
            if Path(source).name == "native-wire.jsonl" and event["evidence"] == "native-record":
                event["evidence"] = "native-protocol-record"
            event.update(source=entry.get("storageSource", source), record=index + 1, chars=len(event.get("text", "")))
            events.append(scrub(event))
    return meta, events, {"upstreamEvents": len([x for x in upstream_events if x.get("type") != "reasoning"]), "parser": UPSTREAM}


def history_records(document):
    thread = document.get("thread", document.get("result", {}).get("thread", document))
    if isinstance(thread, dict) and isinstance(thread.get("turns"), list):
        return thread, [{"type": "native_item", "turn_id": t.get("id"), "timestamp": t.get("startedAt"), "payload": item} for t in thread["turns"] for item in t.get("items", [])]
    return {}, []


def load_file(path):
    path = Path(path)
    if path.suffix == ".jsonl":
        records, malformed = read_jsonl(path)
        meta, events, parser = normalize_records(records, str(path))
        return {"metadata": meta, "events": events, "parser": parser, "warnings": [f"{malformed} 行无法解析"] if malformed else [], "source": str(path)}
    if path.stat().st_size > MAX_BYTES:
        raise ValueError("JSON 超过 64 MiB")
    document = scrub(json.loads(path.read_text()))
    if isinstance(document, dict) and isinstance(document.get("records"), list):
        meta, events, parser = normalize_records(document["records"], str(path))
        metadata = document.get("metadata", meta)
        for event in events:
            event["threadId"] = metadata.get("id")
        header = document.get("header") or {}
        if header.get("base_instructions"):
            text = text_content(header["base_instructions"])
            events.insert(0, {"kind": "system", "text": text, "chars": len(text), "threadId": metadata.get("id"), "raw": header["base_instructions"], "source": str(path), "evidence": "native-header"})
        return {**document, "metadata": metadata, "events": events, "parser": parser}
    if isinstance(document, dict):
        meta, records = history_records(document)
        if records:
            _, events, parser = normalize_records(records, str(path))
            for event in events:
                event["threadId"] = meta.get("id")
            return {"metadata": {k: meta.get(k) for k in ["id", "cwd", "model", "name"]}, "events": events, "parser": parser, "source": str(path)}
    return {"metadata": {}, "events": [{"kind": "audit", "text": text_content(document), "raw": document, "evidence": "evaluation-record", "source": str(path), "chars": len(text_content(document))}], "source": str(path)}


def enrich(view):
    events = view.get("events", [])
    mapping, labels = {}, {}
    for event in events:
        raw = event.get("raw")
        if event.get("kind") == "audit" and isinstance(raw, list):
            for case in raw:
                if isinstance(case, dict) and case.get("conversationId") and case.get("threadId"):
                    mapping[case["conversationId"]] = case["threadId"]
    for event in events:
        raw = event.get("raw")
        if event.get("kind") == "audit" and isinstance(raw, dict):
            for key, label in [("mainConversationId", "Main 主聊"), ("goalConversationId", "Goal 目标会话")]:
                if raw.get(key) in mapping: labels[mapping[raw[key]]] = label
        if not event.get("threadId") and event.get("conversationId") in mapping:
            event["threadId"] = mapping[event["conversationId"]]
    turn_times = {(e.get("threadId"), e.get("turnId")): e.get("timestamp") for e in events if e.get("kind") == "turn/started" and e.get("timestamp")}
    for event in events:
        if not event.get("timestamp") and (event.get("threadId"), event.get("turnId")) in turn_times:
            event["timestamp"] = turn_times[(event.get("threadId"), event.get("turnId"))]
            event["timestampSource"] = "native-protocol turn/started receipt"
    prior, inputs, tools, compactions = {}, [], 0, 0
    for event in events:
        if event["kind"] in ("tool", "tool_call"):
            tools += 1
        if event["kind"] == "compaction":
            compactions += 1
        if event["kind"] in ("user", "steer", "hh_compiled"):
            key = (event.get("threadId") or event.get("conversationId") or event.get("source"), event["evidence"])
            old, current = prior.get(key, ""), event.get("text", "")
            prefix = 0
            for a, b in zip(old, current):
                if a != b:
                    break
                prefix += 1
            event["comparison"] = {"previousChars": len(old), "currentChars": len(current), "commonPrefixChars": prefix, "changed": old != current, "systemReminders": current.count("<system-reminder>"), "sections": re.findall(r"^#{1,4}\s+(.+)$", current, re.M), "meaning": "文本比较，不代表缓存命中率或完整模型上下文"}
            if old:
                event["diff"] = "\n".join(list(difflib.unified_diff(old.splitlines(), current.splitlines(), fromfile="previous input", tofile="current input", lineterm=""))[:500])
            prior[key] = current
            inputs.append(event)
    view["summary"] = {"events": len(events), "inputRecords": len(inputs), "inputChars": sum(e["chars"] for e in inputs), "tools": tools, "compactions": compactions, "cacheHitRate": None}
    view["nativeEvents"] = [e for items in native_threads(view).values() for e in unique_native(items)]
    view["nativeThreads"] = [{"id": key, "label": labels.get(key, "hi harness 原生会话"), "snapshotItems": len(items), "uniqueItems": len(unique_native(items))} for key, items in native_threads(view).items()]
    view["boundary"] = "hi harness 编译候选、实际发送输入与 Codex 持久历史分开显示。持久历史及重建视图不等同于完整出站 LLM 请求；字符数不是 token；未观测的缓存指标保持未知。"
    return scrub(view)


def hh_links(db, thread_id):
    if not db:
        return []
    with connect_readonly(db) as connection:
        tables = {r[0] for r in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "records" not in tables:
            raise ValueError("hi harness 数据库没有 records 表")
        rows = connection.execute("SELECT id,value FROM records WHERE collection='conversation-runtime-sessions' AND EXISTS (SELECT 1 FROM json_each(records.value) WHERE json_extract(value,'$.nativeSessionId')=?)", (thread_id,)).fetchall()
        links = []
        for row in rows:
            for session in json.loads(row["value"]):
                if session.get("nativeSessionId") == thread_id:
                    links.append({"conversationId": row["id"], "sessionId": session.get("sessionId"), "nativeThreadId": thread_id, "profileId": session.get("profileId")})
        runs = connection.execute("SELECT id,value FROM records WHERE collection='conversation-run-details' AND json_extract(value,'$.session.nativeSessionId')=?", (thread_id,)).fetchall()
        for row in runs:
            run = json.loads(row["value"]).get("run", {})
            links.append({"conversationId": run.get("conversationId"), "runId": run.get("runId", row["id"]), "nativeThreadId": thread_id, "trigger": run.get("trigger"), "status": run.get("status")})
    return scrub(links)


class Inspector:
    def __init__(self, home, roots=(), hh_db=None):
        self.home = Path(home).expanduser().resolve()
        self.roots = [self.home, *(Path(p).expanduser().resolve() for p in roots)]
        self.hh_db = Path(hh_db).expanduser().resolve(strict=True) if hh_db else None

    def path(self, value):
        p = Path(value).expanduser().resolve(strict=True)
        if not any(p.is_relative_to(root) for root in self.roots):
            raise ValueError("路径不在启动时允许的根目录内；用 --allow-root 显式添加")
        if any(x.lower() in {"auth", "credentials", "secrets", ".ssh"} for x in p.parts) or re.search(r"(?:auth|token|credential|secret)", p.name, re.I):
            raise ValueError("不读取凭据或认证文件")
        if p.is_file() and p.suffix not in (".jsonl", ".json"):
            raise ValueError("这里只接受 JSONL 或 JSON；SQLite 使用指定 thread ID 的入口")
        return p

    def load(self, value):
        path = self.path(value)
        if path.is_file():
            return enrich(load_file(path))
        names = {"native-wire.jsonl", "compiled.jsonl", "cases.json", "metadata.json", "native-requests.jsonl"}
        files = sorted(p for p in path.iterdir() if p.is_file() and (p.name in names or re.fullmatch(r"(?:history-|native-history-|native-store-)[\w.-]+\.json", p.name)))
        if not files:
            raise ValueError("目录中没有 native-wire.jsonl、compiled.jsonl、cases.json 或 history-*.json")
        if sum(p.stat().st_size for p in files) > MAX_BYTES:
            raise ValueError("所选导出目录超过 64 MiB，请按文件读取")
        views = [load_file(p) for p in files]
        return enrich({"source": str(path), "metadata": {"format": "hi harness audit bundle"}, "datasets": [{"source": v.get("source"), "events": len(v.get("events", []))} for v in views], "events": [e for v in views for e in v.get("events", [])], "warnings": [w for v in views for w in v.get("warnings", [])], "parser": UPSTREAM})

    def thread(self, thread_id, offset=0, limit=1000):
        data = read_native_thread(self.home, thread_id, offset, limit)
        _, events, parser = normalize_records(data["records"], data["source"])
        for event in events:
            event["threadId"] = thread_id
        header = data.get('header') or {}
        if header.get('base_instructions'):
            text = text_content(header['base_instructions'])
            events.insert(0, {'kind': 'system', 'text': text, 'chars': len(text), 'threadId': thread_id,
                             'raw': header['base_instructions'], 'source': data['source'], 'evidence': 'native-header'})
        return enrich({**data, "events": events, "parser": parser, "hhLinks": hh_links(self.hh_db, thread_id)})


def native_threads(view):
    groups = {}
    authoritative = {(e.get("threadId"), e.get("turnId"), e.get("kind")) for e in view.get("events", []) if e.get("evidence") == "native-record" and e.get("kind") in ("user", "assistant")}
    for event in view.get("events", []):
        mirror = {"display_user": "user", "display_assistant": "assistant"}.get(event.get("kind"))
        if mirror and (event.get("threadId"), event.get("turnId"), mirror) in authoritative:
            continue
        source = Path(event.get("source", "")).name
        if event.get("evidence") not in ("native-record", "native-header") or source in ("native-wire.jsonl", "compiled.jsonl"):
            continue
        if event.get("kind") in ("audit", "hh_compiled", "usage"):
            continue
        thread = event.get("threadId") or view.get("metadata", {}).get("id") or "selected-native-file"
        groups.setdefault(thread, []).append(event)
    return groups


def unique_native(events):
    result, positions = [], {}
    for event in events:
        raw = event.get("raw") or {}
        item = raw.get("payload", raw)
        identifier = ("response:" + item["response_id"]) if item.get("response_id") else item.get("id") or item.get("item_id") or raw.get("item_id")
        key = (event.get("threadId"), event.get("turnId"), identifier) if identifier else None
        if key and key in positions:
            result[positions[key]] = event
        else:
            if key: positions[key] = len(result)
            result.append(event)
    return result


def render_upstream(view, thread=None):
    """Keep upstream's complete timeline/search UI; adapt additional native formats."""
    groups = native_threads(view)
    thread = thread or next(iter(groups), "selected-native-file")
    if groups and thread not in groups:
        raise ValueError("请选择数据中存在的原生线程")
    converted = []
    for event in unique_native(groups.get(thread, [])):
        kind = event["kind"]
        ts = event.get("timestamp")
        if not isinstance(ts, str):
            ts = ""
        prefix = f"[{event.get('evidence', 'record')} · {kind}]\n\n"
        base = {"ts": ts, "text": prefix + event.get("text", "")}
        if kind in ("tool", "tool_call"):
            base.update(type="tool_call", name=event.get("name") or "tool", arguments=event.get("text", ""), call_id=event.get("callId", ""))
        elif kind == "tool_result":
            base.update(type="tool_output", output=event.get("text", ""), call_id=event.get("callId", ""))
        elif kind in ("assistant", "display_assistant"):
            base["type"] = "assistant_text"
        elif kind in ("user", "steer", "display_user"):
            base["type"] = "user_message"
        else:
            base["type"] = "agent_commentary"
        converted.append(base)
    return build_html(SessionTree.from_flat({**(view.get("metadata") or {}), "id": thread}, converted))


def read_page(q):
    offset, limit = int(q.get("offset", ["0"])[0]), int(q.get("limit", ["1000"])[0])
    if offset < 0 or not 1 <= limit <= 5000:
        raise ValueError("分页范围无效")
    return offset, limit


def server(inspector, port):
    discovery = Discovery([inspector.hh_db.parent, inspector.hh_db.parent.parent] if inspector.hh_db else [])
    def live_view(q):
        offset, limit = read_page(q)
        if q.get("recent") == ["1"] and "offset" not in q: offset = None
        home, thread, mapping = discovery.conversation(q.get("instance", [""])[0], q.get("conversation", [""])[0], q.get("agent", [None])[0], q.get("native", [None])[0], q.get("scope", [None])[0])
        view = Inspector(home, [], None).thread(thread, offset, limit)
        turns = {e.get('turnId') for e in view['events'] if e.get('turnId')}
        for root in inspector.roots:
            wire = root / 'native-wire.jsonl'
            if wire.is_file():
                captured = load_file(inspector.path(str(wire)))
                view['events'].extend(e for e in captured['events'] if e.get('threadId') == thread
                    and e.get('evidence') in ('hh-wire-input', 'native-protocol-record')
                    and (not e.get('turnId') or e['turnId'] in turns))
        view = enrich(view)
        view["hhLinks"] = [mapping]
        for lane in view.get("nativeThreads", []):
            title = re.sub(r"^(?:Main|Goal)[ ·:：-]*", "", mapping.get("title") or "hi harness 会话", flags=re.I)
            if mapping.get("source") == "workspace-association" and mapping.get("purpose") == "main": title = "工作目录候选"
            lane["label"] = ("Goal · " if mapping.get("purpose") == "goal" else "Main · " if mapping.get("purpose") == "main" else "原生会话 · ") + title
        return view
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def send(self, status, content, kind="application/json; charset=utf-8"):
            data = content if isinstance(content, bytes) else json.dumps(content, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'self'; base-uri 'none'")
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            host = self.headers.get("Host", "")
            if host not in {f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}"}:
                return self.send(403, {"error": "仅允许本机 Host"})
            parsed = urlparse(self.path)
            q = parse_qs(parsed.query)
            try:
                if parsed.path == "/":
                    return self.send(200, (BASE / "index.html").read_bytes(), "text/html; charset=utf-8")
                if parsed.path == "/observer.css":
                    return self.send(200, (BASE / "observer.css").read_bytes(), "text/css; charset=utf-8")
                if parsed.path == "/api/instances":
                    return self.send(200, discovery.discover())
                if parsed.path == "/api/instance":
                    return self.send(200, discovery.select(q.get("id", [""])[0], q.get("agent", [None])[0], q.get("scope", [None])[0]))
                if parsed.path == "/api/conversation":
                    return self.send(200, live_view(q))
                if parsed.path == "/api/config":
                    return self.send(200, {"home": str(inspector.home), "roots": list(map(str, inspector.roots)), "hhDb": str(inspector.hh_db) if inspector.hh_db else None, "parser": UPSTREAM})
                if parsed.path == "/api/catalog":
                    if q.get("mode") != ["standalone"]: raise ValueError("全局Codex目录仅用于独立入口，不属于所选 hi harness 服务")
                    return self.send(200, catalog(inspector.home))
                if parsed.path == "/api/thread":
                    limit, offset = int(q.get("limit", ["1000"])[0]), int(q.get("offset", ["0"])[0])
                    if not 1 <= limit <= 5000 or offset < 0:
                        raise ValueError("分页范围无效")
                    return self.send(200, inspector.thread(q.get("id", [""])[0], None if q.get("recent") == ["1"] and "offset" not in q else offset, limit))
                if parsed.path == "/view":
                    view = live_view(q) if "instance" in q else inspector.thread(q["id"][0], max(0, int(q.get("offset", ["0"])[0]))) if "id" in q else inspector.load(q.get("path", [""])[0])
                    return self.send(200, render_upstream(view, q.get("timelineThread", [None])[0]).encode(), "text/html; charset=utf-8")
                if parsed.path == "/api/load":
                    return self.send(200, inspector.load(q.get("path", [""])[0]))
                return self.send(404, {"error": "not_found"})
            except (ValueError, OSError, json.JSONDecodeError, sqlite3.Error) as error:
                return self.send(400, {"error": str(error)})
    http = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"Native Context Observer: http://127.0.0.1:{http.server_port}", flush=True)
    try:
        http.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        http.server_close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["serve", "export"])
    parser.add_argument("--codex-home", default=str(Path.home() / ".codex"))
    parser.add_argument("--allow-root", action="append", default=[])
    parser.add_argument("--hh-db")
    parser.add_argument("--port", type=int, default=8891)
    parser.add_argument("--thread")
    parser.add_argument("--path")
    parser.add_argument("--out")
    args = parser.parse_args()
    inspector = Inspector(args.codex_home, args.allow_root, args.hh_db)
    if args.command == "serve":
        server(inspector, args.port)
    else:
        if not args.out or bool(args.thread) == bool(args.path):
            parser.error("export 需要 --out，且 --thread/--path 二选一")
        data = inspector.thread(args.thread) if args.thread else inspector.load(args.path)
        target = Path(args.out).expanduser().resolve()
        if target.exists():
            parser.error("输出已存在，请换一个文件名")
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("x", encoding="utf-8") as output:
            json.dump(data, output, ensure_ascii=False, indent=2)
        print(target)


if __name__ == "__main__":
    main()
