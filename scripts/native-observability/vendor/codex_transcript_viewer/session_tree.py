"""Build hierarchical session trees from Codex JSONL transcripts."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

from .parser import extract_conversation, parse_jsonl


@dataclass
class SessionTree:
    """A session and any sub-agents spawned from it."""

    session_id: str
    meta: dict | None
    events: list[dict]
    children: dict[str, SessionTree]
    spawned_agents: list[tuple[str, str, str]]  # agent_id, nickname, call_id
    nickname: str
    depth: int
    source_path: Path | None
    missing: bool = False

    @classmethod
    def from_flat(cls, meta: dict | None, events: list[dict]) -> SessionTree:
        """Wrap a single parsed session without sub-agent discovery."""
        session_id = _session_meta_id(meta)
        return cls(
            session_id=session_id,
            meta=meta,
            events=events,
            children={},
            spawned_agents=extract_spawned_agents(events),
            nickname=_session_nickname(meta) or "Root",
            depth=_session_depth(meta),
            source_path=None,
            missing=False,
        )


def _session_meta_id(meta: dict | None) -> str:
    if not meta:
        return "unknown"
    return str(meta.get("id") or meta.get("session_id") or "unknown")


def _session_nickname(meta: dict | None) -> str:
    if not meta:
        return ""
    nickname = meta.get("agent_nickname")
    if isinstance(nickname, str) and nickname:
        return nickname
    source = meta.get("source")
    if isinstance(source, dict):
        subagent = source.get("subagent")
        if isinstance(subagent, dict):
            spawn = subagent.get("thread_spawn")
            if isinstance(spawn, dict):
                nick = spawn.get("agent_nickname")
                if isinstance(nick, str) and nick:
                    return nick
    return ""


def _session_depth(meta: dict | None) -> int:
    if not meta:
        return 0
    if meta.get("thread_source") == "subagent":
        source = meta.get("source")
        if isinstance(source, dict):
            subagent = source.get("subagent")
            if isinstance(subagent, dict):
                spawn = subagent.get("thread_spawn")
                if isinstance(spawn, dict):
                    depth = spawn.get("depth")
                    if isinstance(depth, int):
                        return depth
        return 1
    return 0


def parse_spawn_output(output: str) -> tuple[str, str] | None:
    text = (output or "").strip()
    if not text:
        return None
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict):
        return None
    agent_id = data.get("agent_id")
    if not isinstance(agent_id, str) or not agent_id:
        return None
    nickname = data.get("nickname")
    return agent_id, nickname if isinstance(nickname, str) else ""


def extract_spawned_agents(events: list[dict]) -> list[tuple[str, str, str]]:
    """Return spawned agents as (agent_id, nickname, call_id) in spawn order."""
    spawn_call_ids: set[str] = set()
    for event in events:
        if event.get("type") == "tool_call" and event.get("name") == "spawn_agent":
            call_id = event.get("call_id", "")
            if call_id:
                spawn_call_ids.add(call_id)

    spawned: list[tuple[str, str, str]] = []
    seen: set[str] = set()
    for event in events:
        if event.get("type") != "tool_output":
            continue
        call_id = event.get("call_id", "")
        if call_id not in spawn_call_ids:
            continue
        parsed = parse_spawn_output(event.get("output", ""))
        if not parsed:
            continue
        agent_id, nickname = parsed
        if agent_id in seen:
            continue
        seen.add(agent_id)
        spawned.append((agent_id, nickname, call_id))
    return spawned


def _unique_search_dirs(*candidates: Path) -> list[Path]:
    """Return search directories in priority order without duplicates."""
    seen: set[Path] = set()
    dirs: list[Path] = []
    for candidate in candidates:
        resolved = candidate.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        dirs.append(resolved)
    return dirs


def collect_search_dirs(
    session_path: Path,
    *,
    anchor_dir: Path | None = None,
) -> list[Path]:
    """Build search paths for locating spawned sub-agent JSONL files.

    Priority:
    1. Directory containing the current session file
    2. Directory containing the originally opened session file (anchor)
    3. Codex default session store (~/.codex/sessions)
    """
    session_path = session_path.resolve()
    anchor = (anchor_dir or session_path.parent).resolve()
    candidates = [session_path.parent, anchor]
    codex_sessions = Path.home() / ".codex" / "sessions"
    if codex_sessions.is_dir():
        candidates.append(codex_sessions)
    return _unique_search_dirs(*candidates)


def default_search_dirs(root_path: Path) -> list[Path]:
    return collect_search_dirs(root_path)


_SESSION_FILE_CACHE: dict[str, Path | None] = {}


def find_session_file(agent_id: str, search_dirs: list[Path]) -> Path | None:
    if agent_id in _SESSION_FILE_CACHE:
        return _SESSION_FILE_CACHE[agent_id]

    suffix = f"{agent_id}.jsonl"
    for search_dir in search_dirs:
        if not search_dir.is_dir():
            continue
        try:
            for path in search_dir.rglob(f"*{suffix}"):
                if path.is_file():
                    _SESSION_FILE_CACHE[agent_id] = path
                    return path
        except OSError:
            continue

    _SESSION_FILE_CACHE[agent_id] = None
    return None


def build_session_tree(
    path: Path,
    *,
    search_dirs: list[Path] | None = None,
    max_depth: int = 16,
    _visited: frozenset[str] | None = None,
    _anchor_dir: Path | None = None,
) -> SessionTree:
    """Load a session JSONL and recursively attach spawned sub-agent sessions."""
    visited = _visited or frozenset()
    resolved = path.resolve()
    anchor = (_anchor_dir or resolved.parent).resolve()
    entries = parse_jsonl(resolved)
    meta, events = extract_conversation(entries)
    session_id = _session_meta_id(meta)
    nickname = _session_nickname(meta)
    if not nickname:
        nickname = "Root" if _session_depth(meta) == 0 else session_id[:8]

    dirs = (
        collect_search_dirs(resolved, anchor_dir=anchor)
        if search_dirs is None
        else search_dirs
    )
    spawned = extract_spawned_agents(events)
    depth = _session_depth(meta)

    children: dict[str, SessionTree] = {}
    if depth < max_depth:
        for agent_id, spawn_nickname, _call_id in spawned:
            if agent_id in visited:
                continue
            child_path = find_session_file(agent_id, dirs)
            if child_path and child_path.resolve() != resolved:
                children[agent_id] = build_session_tree(
                    child_path,
                    search_dirs=dirs,
                    max_depth=max_depth,
                    _visited=visited | {session_id, agent_id},
                    _anchor_dir=anchor,
                )
            else:
                children[agent_id] = SessionTree(
                    session_id=agent_id,
                    meta=None,
                    events=[],
                    children={},
                    spawned_agents=[],
                    nickname=spawn_nickname or agent_id[:8],
                    depth=depth + 1,
                    source_path=None,
                    missing=True,
                )
    else:
        for agent_id, spawn_nickname, _call_id in spawned:
            children[agent_id] = SessionTree(
                session_id=agent_id,
                meta=None,
                events=[],
                children={},
                spawned_agents=[],
                nickname=spawn_nickname or agent_id[:8],
                depth=depth + 1,
                source_path=None,
                missing=True,
            )

    return SessionTree(
        session_id=session_id,
        meta=meta,
        events=events,
        children=children,
        spawned_agents=spawned,
        nickname=nickname,
        depth=depth,
        source_path=resolved,
        missing=False,
    )


def count_agents(session: SessionTree) -> tuple[int, int, int]:
    """Return (total_agents, loaded_agents, missing_agents) including root."""
    total = 1
    loaded = 0 if session.missing else 1
    missing = 1 if session.missing else 0
    for child in session.children.values():
        c_total, c_loaded, c_missing = count_agents(child)
        total += c_total
        loaded += c_loaded
        missing += c_missing
    return total, loaded, missing
