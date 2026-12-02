"""Static analysis of Codex session trees — timing, tool usage, and timeline."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum

from .formatting import format_duration_ms
from .markdown import escape
from .session_tree import SessionTree, count_agents


def _parse_ts(ts_str: str) -> datetime | None:
    if not ts_str:
        return None
    try:
        return datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
    except (ValueError, TypeError):
        return None


def _ts_ms(ts_str: str) -> int | None:
    dt = _parse_ts(ts_str)
    return int(dt.timestamp() * 1000) if dt else None


def _millis_between(start: str, end: str) -> int | None:
    a = _ts_ms(start)
    b = _ts_ms(end)
    if a is None or b is None:
        return None
    return max(b - a, 0)


def _event_ts(event: dict) -> str:
    return str(event.get("ts") or "")


def _tool_category(name: str) -> str:
    lowered = name.lower()
    if name in {"spawn_agent", "wait_agent"}:
        return "Subagent"
    if lowered in {"exec_command", "shell", "bash"}:
        return "Shell"
    if lowered in {"read_file", "read"}:
        return "Read"
    if lowered in {"write_file", "write", "apply_patch", "edit"}:
        return "Write"
    if lowered in {"grep", "rg"}:
        return "Search"
    if lowered in {"list_dir", "glob"}:
        return "Explore"
    return "Other"


_CATEGORY_COLORS = {
    "Shell": "#cc6666",
    "Read": "#81a2be",
    "Write": "#b5bd68",
    "Search": "#de935f",
    "Explore": "#ac92ec",
    "Subagent": "#10a37f",
    "Other": "#808080",
    "LLM": "#5f87ff",
}


_STAGE_RE = re.compile(r"stage\s+`([^`]+)`", re.IGNORECASE)
_AGENT_MD_RE = re.compile(r"agents/(?:[\w.-]+/)*([\w.-]+)\.md")
_SKILL_RE = re.compile(r"skills/([\w.-]+)")
_MD_BASENAME_RE = re.compile(r"/([\w.-]+)\.md")
_JIRA_RE = re.compile(r"([A-Z][A-Z0-9]+-\d+)")


class TaskKind(str, Enum):
    """Known SBS AI coding agent workflow kinds."""

    PM_PRD_ANALYSIS = "pm-prd-analysis"
    INTEGRATION_TEST_GEN_CASE = "integration-test-gen-case"
    INTEGRATION_TEST_PLAN_CASES = "integration-test-plan-cases"
    INTEGRATION_TEST_CASE_GATE_REVIEW = "integration-test-case-gate-review"
    INTEGRATION_TEST = "integration-test"
    GEN_TASKS = "gen-tasks"
    CODE_GEN = "code-gen"
    LOCAL_START = "local_start"
    SBS_AI_CODING_AGENT = "sbs-ai-coding-agent"


# Ordered: more specific patterns first.
_TASK_KIND_RULES: list[tuple[re.Pattern[str], TaskKind]] = [
    (re.compile(r"skills/be-local-start", re.I), TaskKind.LOCAL_START),
    (re.compile(r"skills/fe-local-start", re.I), TaskKind.LOCAL_START),
    (re.compile(r"stage\s+`integration-test-plan-cases`", re.I), TaskKind.INTEGRATION_TEST_PLAN_CASES),
    (re.compile(r"stage\s+`integration-test-case-gate-review`", re.I), TaskKind.INTEGRATION_TEST_CASE_GATE_REVIEW),
    (re.compile(r"stage\s+`integration-test-gen-case`", re.I), TaskKind.INTEGRATION_TEST_GEN_CASE),
    (re.compile(r"agents/requirements-decomposition/pm-prd-analysis", re.I), TaskKind.PM_PRD_ANALYSIS),
    (re.compile(r"agents/coding/gen-tasks", re.I), TaskKind.GEN_TASKS),
    (re.compile(r"agents/coding/code-gen", re.I), TaskKind.CODE_GEN),
    (re.compile(r"agents/quality-assurance/integration-test(?:\.md)?", re.I), TaskKind.INTEGRATION_TEST),
    (re.compile(r"integration-test-gen-case", re.I), TaskKind.INTEGRATION_TEST_GEN_CASE),
    (re.compile(r"integration-test-plan-cases", re.I), TaskKind.INTEGRATION_TEST_PLAN_CASES),
    (re.compile(r"integration-test-case-gate-review", re.I), TaskKind.INTEGRATION_TEST_CASE_GATE_REVIEW),
    (re.compile(r"skills/sbs-ai-coding-agent", re.I), TaskKind.SBS_AI_CODING_AGENT),
]


def extract_task_label(text: str) -> str:
    """Derive a short task label from the first user prompt."""
    if not text:
        return ""

    for pattern, kind in _TASK_KIND_RULES:
        if pattern.search(text):
            return kind.value

    m = _STAGE_RE.search(text)
    if m:
        return m.group(1)

    skills = _SKILL_RE.findall(text)
    task_skills = [s for s in skills if s not in {"artifact-skill", "ai-integration-test-workflow"}]
    if task_skills:
        return task_skills[-1]

    paths = re.findall(r"agents/[\w./-]+\.md", text)
    task_paths = [
        p
        for p in paths
        if "_shared/" not in p and not p.rsplit("/", 1)[-1].startswith("conventions")
    ]
    if task_paths:
        return task_paths[-1].rsplit("/", 1)[-1].removesuffix(".md")

    m = _AGENT_MD_RE.search(text)
    if m:
        return m.group(1)
    m = _MD_BASENAME_RE.search(text)
    if m:
        name = m.group(1)
        if name not in {"conventions", "SKILL"}:
            return name
    return ""


def derive_display_name(session: SessionTree) -> tuple[str, str]:
    """Return (display_name, task_label)."""
    nickname = session.nickname or ("Root" if session.depth == 0 else session.session_id[:8])
    first_user = next(
        (str(e.get("text") or "") for e in session.events if e.get("type") == "user_message"),
        "",
    )
    if session.depth == 0:
        jira = _JIRA_RE.search(first_user)
        if jira:
            task = jira.group(1)
            return f"Root ({task})", task
    task = extract_task_label(first_user)
    if task and session.depth > 0:
        return f"{nickname} ({task})", task
    if task and session.depth == 0:
        return f"Root ({task})", task
    return nickname, task


@dataclass
class ToolCallTiming:
    name: str
    call_id: str
    category: str
    started_at: str
    ended_at: str | None
    duration_ms: int | None
    is_parallel: bool = False
    subagent_session_id: str | None = None
    subagent_display_name: str | None = None


@dataclass
class ToolSummary:
    name: str
    category: str
    count: int
    duration_ms: int


@dataclass
class TokenStats:
    input_tokens: int = 0
    output_tokens: int = 0
    reasoning_tokens: int = 0

    @property
    def total(self) -> int:
        return self.input_tokens + self.output_tokens + self.reasoning_tokens


@dataclass
class SessionTiming:
    session_id: str
    display_name: str
    nickname: str
    task_label: str
    depth: int
    parent_session_id: str | None
    missing: bool
    started_at: str | None
    ended_at: str | None
    wall_duration_ms: int
    tool_call_count: int
    tool_duration_ms: int
    tokens: TokenStats
    by_tool: list[ToolSummary]
    tool_calls: list[ToolCallTiming]
    spawn_call_id: str | None = None
    child_session_ids: list[str] = field(default_factory=list)
    children: list[SessionTiming] = field(default_factory=list)
    anchor_id: str = ""


@dataclass
class SessionTreeAnalysis:
    root: SessionTiming
    total_sessions: int
    loaded_sessions: int
    missing_sessions: int
    total_tool_calls: int
    wall_duration_ms: int
    timeline_start_ms: int
    timeline_end_ms: int
    rows: list[SessionTiming]


def _collect_timestamps(events: list[dict]) -> tuple[str | None, str | None]:
    timestamps = [_event_ts(e) for e in events if _event_ts(e)]
    if not timestamps:
        return None, None
    return timestamps[0], timestamps[-1]


def _build_output_index(events: list[dict]) -> dict[str, dict]:
    outputs: dict[str, dict] = {}
    for event in events:
        if event.get("type") == "tool_output":
            call_id = str(event.get("call_id") or "")
            if call_id:
                outputs[call_id] = event
    return outputs


def _aggregate_tokens(events: list[dict]) -> TokenStats:
    """Peak in/out/reasoning from token_count events (cumulative per session)."""
    stats = TokenStats()
    for event in events:
        if event.get("type") != "token_count":
            continue
        usage = event.get("total") or {}
        if not isinstance(usage, dict):
            continue
        for src_key, attr in (
            ("input_tokens", "input_tokens"),
            ("output_tokens", "output_tokens"),
            ("reasoning_output_tokens", "reasoning_tokens"),
        ):
            val = usage.get(src_key)
            if isinstance(val, (int, float)):
                current = getattr(stats, attr)
                setattr(stats, attr, max(current, int(val)))
    return stats


def extract_tool_calls(events: list[dict]) -> list[ToolCallTiming]:
    """Extract every tool_call event and pair with its output."""
    outputs = _build_output_index(events)
    calls: list[ToolCallTiming] = []
    i = 0
    while i < len(events):
        if events[i].get("type") != "tool_call":
            i += 1
            continue
        batch: list[ToolCallTiming] = []
        while i < len(events) and events[i].get("type") == "tool_call":
            evt = events[i]
            name = str(evt.get("name") or "tool")
            started = _event_ts(evt)
            batch.append(
                ToolCallTiming(
                    name=name,
                    call_id=str(evt.get("call_id") or ""),
                    category=_tool_category(name),
                    started_at=started,
                    ended_at=None,
                    duration_ms=None,
                )
            )
            i += 1
        for call in batch:
            out = outputs.get(call.call_id)
            if out:
                call.ended_at = _event_ts(out)
                call.duration_ms = _millis_between(call.started_at, call.ended_at)
        if len(batch) > 1:
            for call in batch:
                call.is_parallel = True
        calls.extend(batch)
    return calls


def _summarize_tools(calls: list[ToolCallTiming]) -> list[ToolSummary]:
    totals: dict[str, ToolSummary] = {}
    for call in calls:
        key = call.name
        dur = call.duration_ms or 0
        entry = totals.get(key)
        if entry is None:
            totals[key] = ToolSummary(
                name=call.name,
                category=call.category,
                count=1,
                duration_ms=dur,
            )
        else:
            entry.count += 1
            entry.duration_ms += dur
    return sorted(totals.values(), key=lambda s: (-s.duration_ms, -s.count, s.name))


def _summarize_by_category(calls: list[ToolCallTiming]) -> list[ToolSummary]:
    totals: dict[str, ToolSummary] = {}
    for call in calls:
        key = call.category
        dur = call.duration_ms or 0
        entry = totals.get(key)
        if entry is None:
            totals[key] = ToolSummary(
                name=key,
                category=key,
                count=1,
                duration_ms=dur,
            )
        else:
            entry.count += 1
            entry.duration_ms += dur
    return sorted(totals.values(), key=lambda s: (-s.duration_ms, -s.count, s.name))


def _call_interval(call: ToolCallTiming) -> tuple[int, int] | None:
    start = _ts_ms(call.started_at)
    if start is None:
        return None
    end = _ts_ms(call.ended_at or "") if call.ended_at else start
    if end is None or end < start:
        end = start + (call.duration_ms or 0)
    return start, max(end, start)


def _interval_union_ms(intervals: list[tuple[int, int]]) -> int:
    if not intervals:
        return 0
    ordered = sorted(intervals)
    merged: list[tuple[int, int]] = [ordered[0]]
    for start, end in ordered[1:]:
        last_start, last_end = merged[-1]
        if start <= last_end:
            merged[-1] = (last_start, max(last_end, end))
        else:
            merged.append((start, end))
    return sum(end - start for start, end in merged)


def _tool_union_ms(calls: list[ToolCallTiming]) -> int:
    """Wall-clock time covered by any tool call (parallel intervals merged)."""
    intervals: list[tuple[int, int]] = []
    for call in calls:
        iv = _call_interval(call)
        if iv:
            intervals.append(iv)
    return _interval_union_ms(intervals)


def _summarize_tools_by_union(calls: list[ToolCallTiming]) -> list[ToolSummary]:
    """Per-tool wall-active time (interval union within each tool name)."""
    by_name: dict[str, list[tuple[int, int]]] = {}
    categories: dict[str, str] = {}
    counts: dict[str, int] = {}
    for call in calls:
        iv = _call_interval(call)
        if not iv:
            continue
        by_name.setdefault(call.name, []).append(iv)
        categories[call.name] = call.category
        counts[call.name] = counts.get(call.name, 0) + 1
    summaries = [
        ToolSummary(
            name=name,
            category=categories[name],
            count=counts[name],
            duration_ms=_interval_union_ms(ivs),
        )
        for name, ivs in by_name.items()
    ]
    return sorted(summaries, key=lambda s: (-s.duration_ms, -s.count, s.name))


def _summarize_by_category_union(calls: list[ToolCallTiming]) -> list[ToolSummary]:
    by_cat: dict[str, list[tuple[int, int]]] = {}
    counts: dict[str, int] = {}
    for call in calls:
        iv = _call_interval(call)
        if not iv:
            continue
        by_cat.setdefault(call.category, []).append(iv)
        counts[call.category] = counts.get(call.category, 0) + 1
    summaries = [
        ToolSummary(
            name=cat,
            category=cat,
            count=counts[cat],
            duration_ms=_interval_union_ms(ivs),
        )
        for cat, ivs in by_cat.items()
    ]
    return sorted(summaries, key=lambda s: (-s.duration_ms, -s.count, s.name))


def _build_time_breakdown(timing: "SessionTiming") -> dict:
    calls = timing.tool_calls
    tool_union_ms = _tool_union_ms(calls)
    tool_work_ms = sum(c.duration_ms or 0 for c in calls)
    llm_ms = max(0, timing.wall_duration_ms - tool_union_ms)
    wall = timing.wall_duration_ms or 1

    def pct_of_wall(ms: int) -> float:
        return round((ms / wall) * 100, 1) if wall > 0 else 0.0

    def pct_of_work(ms: int) -> float:
        return round((ms / tool_work_ms) * 100, 1) if tool_work_ms > 0 else 0.0

    by_tool_work = timing.by_tool
    by_category_work = _summarize_by_category(calls)
    by_tool_active = _summarize_tools_by_union(calls)
    by_category_active = _summarize_by_category_union(calls)

    return {
        "wall_ms": timing.wall_duration_ms,
        "llm_ms": llm_ms,
        "llm_pct": pct_of_wall(llm_ms),
        "tool_union_ms": tool_union_ms,
        "tool_union_pct": pct_of_wall(tool_union_ms),
        "tool_work_ms": tool_work_ms,
        "tool_work_pct": pct_of_wall(tool_work_ms),
        "by_category": [
            {
                "name": s.category,
                "count": s.count,
                "duration_ms": s.duration_ms,
                "active_ms": next(
                    (a.duration_ms for a in by_category_active if a.name == s.category),
                    0,
                ),
                "pct": pct_of_work(s.duration_ms),
                "pct_wall": pct_of_wall(s.duration_ms),
                "color": _CATEGORY_COLORS.get(s.category, "#808080"),
            }
            for s in by_category_work
        ],
        "by_tool": [
            {
                "name": s.name,
                "category": s.category,
                "count": s.count,
                "duration_ms": s.duration_ms,
                "active_ms": next(
                    (a.duration_ms for a in by_tool_active if a.name == s.name),
                    0,
                ),
                "pct": pct_of_work(s.duration_ms),
                "pct_wall": pct_of_wall(s.duration_ms),
                "color": _CATEGORY_COLORS.get(s.category, "#808080"),
            }
            for s in by_tool_work
        ],
    }


def _spawn_parent_map(session: SessionTree) -> dict[str, tuple[str, str, str]]:
    """child_session_id -> (parent_id, spawn_call_id, spawn_nickname)."""
    mapping: dict[str, tuple[str, str, str]] = {}

    def walk(node: SessionTree, parent_id: str | None) -> None:
        for agent_id, nickname, call_id in node.spawned_agents:
            mapping[agent_id] = (node.session_id, call_id, nickname)
        for child in node.children.values():
            walk(child, node.session_id)

    walk(session, None)
    return mapping


def analyze_session(
    session: SessionTree,
    *,
    parent_session_id: str | None,
    spawn_call_id: str | None,
    child_timings: dict[str, SessionTiming],
    spawn_map: dict[str, tuple[str, str, str]],
) -> SessionTiming:
    events = session.events
    started_at, ended_at = _collect_timestamps(events)
    wall_duration_ms = (
        _millis_between(started_at, ended_at) or 0 if started_at and ended_at else 0
    )
    display_name, task_label = derive_display_name(session)
    tool_calls = extract_tool_calls(events)

    spawn_by_call = {
        call_id: agent_id
        for agent_id, _nick, call_id in session.spawned_agents
    }

    for call in tool_calls:
        if call.name != "spawn_agent":
            continue
        agent_id = spawn_by_call.get(call.call_id)
        if not agent_id:
            continue
        child = child_timings.get(agent_id)
        call.subagent_session_id = agent_id
        if child:
            call.subagent_display_name = child.display_name
            if not child.missing:
                call.duration_ms = child.wall_duration_ms
                call.ended_at = child.ended_at

    child_ids = [agent_id for agent_id, _n, _c in session.spawned_agents]
    anchor_id = (
        f"agent-{session.session_id[:12]}"
        if session.depth > 0
        else "session-root"
    )

    timing = SessionTiming(
        session_id=session.session_id,
        display_name=display_name,
        nickname=session.nickname or session.session_id[:8],
        task_label=task_label,
        depth=session.depth,
        parent_session_id=parent_session_id,
        missing=session.missing,
        started_at=started_at,
        ended_at=ended_at,
        wall_duration_ms=wall_duration_ms,
        tool_call_count=len(tool_calls),
        tool_duration_ms=sum(c.duration_ms or 0 for c in tool_calls),
        tokens=_aggregate_tokens(events),
        by_tool=_summarize_tools(tool_calls),
        tool_calls=tool_calls,
        spawn_call_id=spawn_call_id,
        child_session_ids=child_ids,
        anchor_id=anchor_id,
    )
    return timing


def analyze_session_tree(session: SessionTree) -> SessionTreeAnalysis:
    spawn_map = _spawn_parent_map(session)
    timings: dict[str, SessionTiming] = {}

    def walk(node: SessionTree) -> None:
        for agent_id, child in node.children.items():
            walk(child)
        parent_id, spawn_call_id, _nick = spawn_map.get(
            node.session_id, (None, None, "")
        )
        timings[node.session_id] = analyze_session(
            node,
            parent_session_id=parent_id,
            spawn_call_id=spawn_call_id,
            child_timings=timings,
            spawn_map=spawn_map,
        )

    walk(session)

    def attach_children(node: SessionTree, timing: SessionTiming) -> None:
        ordered: list[SessionTiming] = []
        for agent_id, _nick, _call in node.spawned_agents:
            child_timing = timings.get(agent_id)
            if child_timing:
                ordered.append(child_timing)
        timing.children = ordered
        for agent_id, child in node.children.items():
            child_timing = timings.get(agent_id)
            if child_timing:
                attach_children(child, child_timing)

    root = timings[session.session_id]
    attach_children(session, root)

    total_agents, loaded_agents, missing_agents = count_agents(session)
    rows: list[SessionTiming] = []

    def flatten(t: SessionTiming) -> None:
        rows.append(t)
        for child in t.children:
            flatten(child)

    flatten(root)

    all_tool_calls = sum(t.tool_call_count for t in rows)
    timeline_start_ms = _ts_ms(root.started_at or "") or 0
    timeline_end_ms = _ts_ms(root.ended_at or "") or timeline_start_ms

    return SessionTreeAnalysis(
        root=root,
        total_sessions=total_agents,
        loaded_sessions=loaded_agents,
        missing_sessions=missing_agents,
        total_tool_calls=all_tool_calls,
        wall_duration_ms=root.wall_duration_ms,
        timeline_start_ms=timeline_start_ms,
        timeline_end_ms=timeline_end_ms,
        rows=rows,
    )


# ---------------------------------------------------------------------------
# Serialization + HTML embed
# ---------------------------------------------------------------------------


def _timing_to_dict(t: SessionTiming) -> dict:
    return {
        "session_id": t.session_id,
        "display_name": t.display_name,
        "nickname": t.nickname,
        "task_label": t.task_label,
        "depth": t.depth,
        "parent_session_id": t.parent_session_id,
        "missing": t.missing,
        "started_at": t.started_at,
        "ended_at": t.ended_at,
        "start_ms": _ts_ms(t.started_at or ""),
        "end_ms": _ts_ms(t.ended_at or ""),
        "wall_duration_ms": t.wall_duration_ms,
        "tool_call_count": t.tool_call_count,
        "tool_duration_ms": t.tool_duration_ms,
        "tokens": {
            "in": t.tokens.input_tokens,
            "out": t.tokens.output_tokens,
            "reasoning": t.tokens.reasoning_tokens,
        },
        "time_breakdown": _build_time_breakdown(t),
        "anchor_id": t.anchor_id,
        "spawn_call_id": t.spawn_call_id,
        "child_session_ids": t.child_session_ids,
        "by_tool": [
            {
                "name": s.name,
                "category": s.category,
                "count": s.count,
                "duration_ms": s.duration_ms,
                "color": _CATEGORY_COLORS.get(s.category, "#808080"),
            }
            for s in t.by_tool
        ],
        "tool_calls": [
            {
                "name": c.name,
                "call_id": c.call_id,
                "category": c.category,
                "started_at": c.started_at,
                "ended_at": c.ended_at,
                "start_ms": _ts_ms(c.started_at),
                "end_ms": _ts_ms(c.ended_at or ""),
                "duration_ms": c.duration_ms,
                "is_parallel": c.is_parallel,
                "subagent_session_id": c.subagent_session_id,
                "subagent_display_name": c.subagent_display_name,
                "color": _CATEGORY_COLORS.get(c.category, "#808080"),
            }
            for c in t.tool_calls
        ],
        "children": [_timing_to_dict(c) for c in t.children],
    }


def analysis_to_json(analysis: SessionTreeAnalysis) -> str:
    payload = {
        "wall_duration_ms": analysis.wall_duration_ms,
        "wall_duration_label": format_duration_ms(analysis.wall_duration_ms),
        "total_tool_calls": analysis.total_tool_calls,
        "total_sessions": analysis.total_sessions,
        "loaded_sessions": analysis.loaded_sessions,
        "timeline_start_ms": analysis.timeline_start_ms,
        "timeline_end_ms": analysis.timeline_end_ms,
        "timeline_span_ms": max(
            analysis.timeline_end_ms - analysis.timeline_start_ms, 1
        ),
        "rows": [_timing_to_dict(r) for r in analysis.rows],
        "root": _timing_to_dict(analysis.root),
        "root_tokens": {
            "in": analysis.root.tokens.input_tokens,
            "out": analysis.root.tokens.output_tokens,
            "reasoning": analysis.root.tokens.reasoning_tokens,
        },
    }
    return json.dumps(payload, ensure_ascii=False)


def render_analysis_embed(analysis: SessionTreeAnalysis) -> tuple[str, str, str]:
    """Return (header_button_html, modal_html, analysis_json)."""
    btn = (
        '<button type="button" class="analysis-open-btn" id="open-analysis" '
        'aria-label="Session analysis" '
        f'title="Session analysis — {escape(format_duration_ms(analysis.wall_duration_ms))} wall, '
        f'{analysis.total_tool_calls} tool calls, {analysis.loaded_sessions} agents">'
        "📊"
        "</button>"
    )
    modal = (
        '<div id="analysis-modal" class="analysis-modal" hidden>'
        '<div class="analysis-modal-backdrop" id="analysis-backdrop"></div>'
        '<div class="analysis-modal-panel" role="dialog" aria-labelledby="analysis-title">'
        '<div class="analysis-modal-header">'
        '<h2 id="analysis-title">Session Timeline</h2>'
        '<button type="button" class="analysis-close-btn" id="close-analysis" '
        'aria-label="Close">✕</button>'
        "</div>"
        '<div class="analysis-modal-summary" id="analysis-summary"></div>'
        '<div class="analysis-legend">'
        '<span class="analysis-legend-title">图例</span>'
        '<span class="analysis-legend-item">'
        '<span class="legend-swatch legend-bar"></span>色块：agent 活跃时段（宽=时长，高=token）</span>'
        '<span class="analysis-legend-item">'
        '<span class="legend-swatch legend-tool"></span>底部细条：单次 tool call（颜色=类别，悬停看名称）</span>'
        '<span class="analysis-legend-item">'
        '<span class="legend-swatch legend-nest">└</span>缩进：子 agent 嵌套</span>'
        '<span class="analysis-legend-item legend-hint">点击色块查看耗时汇总</span>'
        '</div>'
        '<div class="analysis-gantt-wrap">'
        '<div class="analysis-gantt-axis" id="analysis-axis"></div>'
        '<div class="analysis-gantt" id="analysis-gantt"></div>'
        "</div>"
        '<div class="analysis-detail" id="analysis-detail">'
        '<div class="analysis-detail-placeholder">'
        "点击色块查看该 agent 的耗时与 tool 汇总。"
        "</div>"
        "</div>"
        '<div class="analysis-tooltip" id="analysis-tooltip" hidden></div>'
        "</div>"
        "</div>"
    )
    return btn, modal, analysis_to_json(analysis)
