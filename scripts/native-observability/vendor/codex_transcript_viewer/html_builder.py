"""Build a self-contained HTML viewer from parsed Codex session events."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime
from importlib import resources

from .formatting import format_ts, format_ts_full
from .markdown import escape, render_markdown
from .session_analysis import analyze_session_tree, render_analysis_embed
from .session_tree import SessionTree, count_agents


def _load_asset(name: str) -> str:
    """Load a bundled CSS or JS asset from the package."""
    return resources.files(__package__).joinpath(name).read_text(encoding="utf-8")


@dataclass
class RenderContext:
    sidebar_items: list[str] = field(default_factory=list)
    message_blocks: list[str] = field(default_factory=list)
    anchor_counter: int = 0

    def next_anchor(self, session_id: str) -> str:
        self.anchor_counter += 1
        short = session_id[:8] if session_id else "root"
        return f"msg-{short}-{self.anchor_counter}"


def build_html(session: SessionTree) -> str:
    """Build a self-contained HTML string from a session tree."""
    meta = session.meta
    session_id = session.session_id
    model = meta.get("model_provider", "") if meta else ""
    cli_version = meta.get("cli_version", "") if meta else ""
    cwd = meta.get("cwd", "") if meta else ""
    branch = meta.get("git", {}).get("branch", "") if meta else ""
    commit = (meta.get("git", {}).get("commit_hash", "") or "")[:12] if meta else ""
    session_ts = meta.get("timestamp", "") if meta else ""

    total_agents, loaded_agents, missing_agents = count_agents(session)
    sub_agents = total_agents - 1
    agent_summary = "none"
    if sub_agents:
        agent_summary = f"{sub_agents} sub-agent(s), {loaded_agents - 1} loaded"
        if missing_agents:
            agent_summary += f", {missing_agents} missing"

    ctx = RenderContext()
    _render_session_timeline(session, ctx, nested=False)

    analysis = analyze_session_tree(session)
    analysis_btn, analysis_modal, analysis_json = render_analysis_embed(analysis)

    css = _load_asset("style.css")
    js = _load_asset("viewer.js")

    sidebar_html = "\n".join(ctx.sidebar_items)
    messages_html = "\n".join(ctx.message_blocks)
    generated = datetime.now().strftime("%Y-%m-%d %H:%M")

    root_label = escape(session.nickname or "Root")
    root_badge = (
        f'<span class="agent-root-badge">{root_label}</span>'
        if session.depth == 0
        else ""
    )

    return _HTML_TEMPLATE.format(
        title=escape(session_id[:12]),
        css=css,
        js=js,
        sidebar_html=sidebar_html,
        messages_html=messages_html,
        session_id_short=escape(session_id[:12]),
        session_ts_short=escape(format_ts_full(session_ts)),
        session_id=escape(session_id),
        session_ts=escape(format_ts_full(session_ts)),
        model=escape(model),
        cli_version=escape(cli_version),
        cwd=escape(cwd),
        git_info=escape(branch) + ((" @ " + escape(commit)) if commit else ""),
        generated=generated,
        agent_summary=escape(agent_summary),
        root_badge=root_badge,
        analysis_btn=analysis_btn,
        analysis_modal=analysis_modal,
        analysis_json=analysis_json,
    )


def _spawn_call_ids(session: SessionTree) -> set[str]:
    return {call_id for _agent_id, _nickname, call_id in session.spawned_agents}


def _render_session_timeline(
    session: SessionTree,
    ctx: RenderContext,
    *,
    nested: bool,
) -> None:
    spawn_ids = _spawn_call_ids(session)
    injected_children: set[str] = set()

    for event in session.events:
        anchor = ctx.next_anchor(session.session_id)
        handler = _EVENT_HANDLERS.get(event["type"])
        if handler:
            handler(event, format_ts(event["ts"]), anchor, ctx, session)

        if event.get("type") == "tool_output" and event.get("call_id") in spawn_ids:
            for agent_id, _nickname, call_id in session.spawned_agents:
                if call_id != event.get("call_id") or agent_id in injected_children:
                    continue
                child = session.children.get(agent_id)
                if child:
                    _render_agent_block(child, ctx)
                    injected_children.add(agent_id)
                break


def _render_agent_block(child: SessionTree, ctx: RenderContext) -> None:
    section_id = f"agent-{child.session_id[:12]}"
    label = escape(child.nickname or child.session_id[:8])
    depth = min(child.depth, 6)
    missing_note = (
        '<span class="agent-missing-badge">transcript missing</span>'
        if child.missing
        else ""
    )

    ctx.sidebar_items.append(
        f'<div class="agent-group open" data-depth="{depth}" data-agent-id="{escape(child.session_id[:12])}">'
        f'<a class="agent-group-header" href="#{section_id}" data-toggle-agent>'
        f'<span class="agent-chevron">▼</span>'
        f'<span class="agent-group-label">🤖 {label}</span>{missing_note}</a>'
        f'<div class="agent-group-body">'
    )

    if child.missing:
        ctx.sidebar_items.append(
            f'<span class="tree-node tree-role-system agent-missing-node">'
            f'<span class="tree-content">⚠ No transcript for {label}</span></span>'
        )
        ctx.message_blocks.append(
            f'<div class="agent-block missing" id="{section_id}" data-depth="{depth}">'
            f'<div class="agent-block-header">'
            f'<span class="agent-block-title">🤖 Sub-agent: {label}</span>'
            f'<span class="agent-block-meta">ID {escape(child.session_id)}</span>'
            f"</div>"
            f'<div class="agent-block-missing">'
            f"Sub-agent transcript was not found on disk. "
            f"The parent session recorded <code>spawn_agent</code> for this agent, "
            f"but no matching JSONL file is available in the search paths."
            f"</div></div>"
        )
    else:
        child_missing = sum(1 for c in child.children.values() if c.missing)
        meta_bits = [f"depth {child.depth}", f"{len(child.events)} events"]
        if child.children:
            meta_bits.append(f"{len(child.children)} nested spawn(s)")
        if child_missing:
            meta_bits.append(f"{child_missing} missing")

        ctx.message_blocks.append(
            f'<div class="agent-block" id="{section_id}" data-depth="{depth}">'
            f'<div class="agent-block-header">'
            f'<span class="agent-block-title">🤖 Sub-agent: {label}</span>'
            f'<span class="agent-block-meta">{escape(", ".join(meta_bits))}</span>'
            f"</div>"
            f'<div class="agent-block-body">'
        )
        _render_session_timeline(child, ctx, nested=True)
        ctx.message_blocks.append("</div></div>")

    ctx.sidebar_items.append("</div></div>")


# ---------------------------------------------------------------------------
# Per-event-type rendering functions
# ---------------------------------------------------------------------------

def _append_sidebar(ctx: RenderContext, html: str) -> None:
    ctx.sidebar_items.append(html)


def _append_message(ctx: RenderContext, html: str) -> None:
    ctx.message_blocks.append(html)


def _render_user_message(evt, ts, anchor, ctx: RenderContext, _session: SessionTree):
    text_preview = evt["text"][:80].replace("\n", " ")
    _append_sidebar(
        ctx,
        f'<a class="tree-node tree-role-user" href="#{anchor}">'
        f'<span class="tree-ts">{ts}</span> '
        f'<span class="tree-content">👤 {escape(text_preview)}</span></a>',
    )
    _append_message(
        ctx,
        f'<div class="user-message" id="{anchor}">'
        f'<div class="message-timestamp">{ts}</div>'
        f'<div class="markdown-content">{render_markdown(evt["text"])}</div>'
        f"</div>",
    )


def _render_reasoning(evt, ts, anchor, ctx: RenderContext, _session: SessionTree):
    _append_sidebar(
        ctx,
        f'<a class="tree-node tree-role-thinking" href="#{anchor}">'
        f'<span class="tree-ts">{ts}</span> '
        f'<span class="tree-content">💭 {escape(evt["text"][:60])}</span></a>',
    )
    _append_message(
        ctx,
        f'<div class="thinking-block" id="{anchor}">'
        f'<div class="message-timestamp">{ts}</div>'
        f'<div class="thinking-text">{escape(evt["text"])}</div>'
        f"</div>",
    )


def _render_agent_commentary(evt, ts, anchor, ctx: RenderContext, _session: SessionTree):
    _append_sidebar(
        ctx,
        f'<a class="tree-node tree-role-assistant" href="#{anchor}">'
        f'<span class="tree-ts">{ts}</span> '
        f'<span class="tree-content">💬 {escape(evt["text"][:60])}</span></a>',
    )
    _append_message(
        ctx,
        f'<div class="commentary-message" id="{anchor}">'
        f'<div class="message-timestamp">{ts}</div>'
        f'<div class="markdown-content">{render_markdown(evt["text"])}</div>'
        f"</div>",
    )


def _render_assistant_text(evt, ts, anchor, ctx: RenderContext, _session: SessionTree):
    phase = evt.get("phase") or ""
    is_final = phase == "final_answer"
    phase_label = f" ({phase})" if phase else ""
    preview = evt["text"][:60].replace("\n", " ")
    role_classes = "tree-node tree-role-assistant"
    if is_final:
        role_classes += " tree-role-answer"
    icon = "✅" if is_final else "🤖"
    message_classes = "assistant-message final-answer" if is_final else "assistant-message"
    _append_sidebar(
        ctx,
        f'<a class="{role_classes}" href="#{anchor}">'
        f'<span class="tree-ts">{ts}</span> '
        f'<span class="tree-content">{icon} {escape(preview)}</span></a>',
    )
    _append_message(
        ctx,
        f'<div class="{message_classes}" id="{anchor}">'
        f'<div class="message-timestamp">{ts}{escape(phase_label)}</div>'
        f'<div class="assistant-text markdown-content">{render_markdown(evt["text"])}</div>'
        f"</div>",
    )


def _spawn_agent_hint(evt, session: SessionTree) -> str:
    for agent_id, nickname, call_id in session.spawned_agents:
        if call_id != evt.get("call_id"):
            continue
        child = session.children.get(agent_id)
        label = nickname or (child.nickname if child else agent_id[:8])
        section_id = f"agent-{agent_id[:12]}"
        if child and child.missing:
            return (
                f'<div class="spawn-agent-hint missing">'
                f"Sub-agent <strong>{escape(label)}</strong> "
                f"(<code>{escape(agent_id[:12])}</code>) — transcript not found"
                f"</div>"
            )
        return (
            f'<div class="spawn-agent-hint">'
            f'Spawned sub-agent <a href="#{section_id}"><strong>{escape(label)}</strong></a>'
            f"</div>"
        )
    return ""


def _render_tool_call(evt, ts, anchor, ctx: RenderContext, session: SessionTree):
    name = evt["name"]
    try:
        args = json.loads(evt["arguments"])
        args_preview = (
            args.get("cmd", "")[:80]
            if name == "exec_command"
            else json.dumps(args, indent=None)[:80]
        )
    except (json.JSONDecodeError, TypeError):
        args_preview = evt["arguments"][:80]

    icon = "⚡"
    if name in {"spawn_agent", "wait_agent", "close_agent", "resume_agent"}:
        icon = "🧩"

    _append_sidebar(
        ctx,
        f'<a class="tree-node tree-role-tool" href="#{anchor}">'
        f'<span class="tree-ts">{ts}</span> '
        f'<span class="tree-content">{icon} {escape(name)}: {escape(args_preview)}</span></a>',
    )

    try:
        args_obj = json.loads(evt["arguments"])
        if name == "exec_command":
            args_display = (
                f'<span class="tool-command">$ {escape(args_obj.get("cmd", ""))}</span>'
            )
        else:
            args_display = f"<pre>{escape(json.dumps(args_obj, indent=2))}</pre>"
    except (json.JSONDecodeError, TypeError):
        args_display = f"<pre>{escape(evt['arguments'])}</pre>"

    spawn_hint = _spawn_agent_hint(evt, session) if name == "spawn_agent" else ""

    _append_message(
        ctx,
        f'<div class="tool-execution pending" id="{anchor}">'
        f'<div class="message-timestamp">{ts}</div>'
        f'<div class="tool-header"><span class="tool-name">{escape(name)}</span></div>'
        f'<div class="tool-args">{args_display}</div>'
        f"{spawn_hint}"
        f"</div>",
    )


def _render_tool_output(evt, ts, anchor, ctx: RenderContext, session: SessionTree):
    output = evt["output"]
    truncated = len(output) > 2000
    preview = output[:2000]

    spawn_hint = ""
    if evt.get("call_id") in _spawn_call_ids(session):
        spawn_hint = _spawn_agent_hint(evt, session)

    _append_sidebar(
        ctx,
        f'<a class="tree-node tree-role-tool" href="#{anchor}">'
        f'<span class="tree-ts">{ts}</span> '
        f'<span class="tree-content">📤 output ({len(output)} chars)</span></a>',
    )

    expandable_class = " expandable" if truncated else ""
    expand_hint = (
        f'\n<span class="expand-hint">[click to expand {len(output)} chars]</span>'
        if truncated
        else ""
    )

    _append_message(
        ctx,
        f'<div class="tool-execution success" id="{anchor}">'
        f'<div class="tool-output{expandable_class}" onclick="this.classList.toggle(\'expanded\')">'
        f'<div class="output-preview"><pre>{escape(preview)}{expand_hint}</pre></div>'
        f'<div class="output-full"><pre>{escape(output)}</pre></div>'
        f"</div>"
        f"{spawn_hint}"
        f"</div>",
    )


def _render_task_complete(evt, ts, anchor, ctx: RenderContext, _session: SessionTree):
    preview = evt["text"][:60].replace("\n", " ")
    _append_sidebar(
        ctx,
        f'<a class="tree-node tree-role-assistant tree-role-answer" href="#{anchor}">'
        f'<span class="tree-ts">{ts}</span> '
        f'<span class="tree-content">✅ {escape(preview)}</span></a>',
    )
    _append_message(
        ctx,
        f'<div class="assistant-message final-answer" id="{anchor}">'
        f'<div class="message-timestamp">{ts} — final answer</div>'
        f'<div class="assistant-text markdown-content">{render_markdown(evt["text"])}</div>'
        f"</div>",
    )


def _render_task_started(evt, ts, anchor, ctx: RenderContext, _session: SessionTree):
    _append_sidebar(
        ctx,
        f'<a class="tree-node tree-role-system" href="#{anchor}">'
        f'<span class="tree-ts">{ts}</span> '
        f'<span class="tree-content">▶ Turn started</span></a>',
    )
    _append_message(
        ctx,
        f'<div class="system-event" id="{anchor}">'
        f'<div class="message-timestamp">{ts}</div>'
        f'<span class="event-label">▶ Turn started</span>'
        f"</div>",
    )


def _render_turn_aborted(evt, ts, anchor, ctx: RenderContext, _session: SessionTree):
    reason = escape(evt["reason"])
    _append_sidebar(
        ctx,
        f'<a class="tree-node tree-role-error" href="#{anchor}">'
        f'<span class="tree-ts">{ts}</span> '
        f'<span class="tree-content">⛔ Turn aborted: {reason}</span></a>',
    )
    _append_message(
        ctx,
        f'<div class="system-event error-event" id="{anchor}">'
        f'<div class="message-timestamp">{ts}</div>'
        f'<span class="event-label error-text">⛔ Turn aborted: {reason}</span>'
        f"</div>",
    )


def _render_thread_rolled_back(evt, ts, anchor, ctx: RenderContext, _session: SessionTree):
    n = evt["num_turns"]
    _append_sidebar(
        ctx,
        f'<a class="tree-node tree-role-system" href="#{anchor}">'
        f'<span class="tree-ts">{ts}</span> '
        f'<span class="tree-content">↩ Rolled back {n} turn(s)</span></a>',
    )
    _append_message(
        ctx,
        f'<div class="system-event" id="{anchor}">'
        f'<div class="message-timestamp">{ts}</div>'
        f'<span class="event-label">↩ Rolled back {n} turn(s)</span>'
        f"</div>",
    )


def _render_token_count(evt, ts, anchor, ctx: RenderContext, _session: SessionTree):
    total = evt["total"]
    if total.get("input_tokens", 0) <= 0:
        return
    tok_str = (
        f"in:{total.get('input_tokens',0):,} "
        f"out:{total.get('output_tokens',0):,} "
        f"reasoning:{total.get('reasoning_output_tokens',0):,}"
    )
    _append_sidebar(
        ctx,
        f'<a class="tree-node tree-role-system" href="#{anchor}">'
        f'<span class="tree-ts">{ts}</span> '
        f'<span class="tree-content">📊 {tok_str}</span></a>',
    )
    _append_message(
        ctx,
        f'<div class="token-count" id="{anchor}">'
        f'<div class="message-timestamp">{ts}</div>'
        f'<span class="event-label">📊 Tokens — {tok_str}</span>'
        f"</div>",
    )


_EVENT_HANDLERS = {
    "user_message": _render_user_message,
    "reasoning": _render_reasoning,
    "agent_commentary": _render_agent_commentary,
    "assistant_text": _render_assistant_text,
    "tool_call": _render_tool_call,
    "tool_output": _render_tool_output,
    "task_complete": _render_task_complete,
    "task_started": _render_task_started,
    "turn_aborted": _render_turn_aborted,
    "thread_rolled_back": _render_thread_rolled_back,
    "token_count": _render_token_count,
}


# ---------------------------------------------------------------------------
# HTML shell template
# ---------------------------------------------------------------------------

_HTML_TEMPLATE = """\
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Codex CLI Session — {title}</title>
  <style>{css}</style>
</head>
<body>
  <button id="hamburger" onclick="document.getElementById('sidebar').classList.toggle('open'); document.getElementById('sidebar-overlay').classList.toggle('open')">☰</button>
  <div id="sidebar-overlay" onclick="document.getElementById('sidebar').classList.remove('open'); this.classList.remove('open')"></div>
  <div id="app">
    <aside id="sidebar">
      <div class="sidebar-header">
        <h2>CODEX CLI SESSION {root_badge}</h2>
        <div class="sidebar-meta">{session_id_short} · {session_ts_short}</div>
        <div class="sidebar-meta">Sub-agents: {agent_summary}</div>
        <input type="text" class="sidebar-search" id="tree-search" placeholder="Filter entries..." oninput="filterTree(this.value)">
        <div class="sidebar-filters">
          <button class="filter-btn active" data-filter="default" onclick="setFilter('default', this)">Default</button>
          <button class="filter-btn" data-filter="no-tools" onclick="setFilter('no-tools', this)">No tools</button>
          <button class="filter-btn" data-filter="user-only" onclick="setFilter('user-only', this)">User</button>
          <button class="filter-btn" data-filter="answers" onclick="setFilter('answers', this)">Answers</button>
          <button class="filter-btn" data-filter="all" onclick="setFilter('all', this)">All</button>
        </div>
      </div>
      <div class="tree-container" id="tree-container">{sidebar_html}</div>
    </aside>
    <main id="content">
      <div class="header">
        <h1><span class="codex-logo">CODEX</span> Session Transcript</h1>
        <div class="header-info">
          <div class="info-item"><span class="info-label">Session ID</span><span class="info-value">{session_id}</span></div>
          <div class="info-item"><span class="info-label">Timestamp</span><span class="info-value">{session_ts}</span></div>
          <div class="info-item"><span class="info-label">Sub-agents</span><span class="info-value">{agent_summary}</span></div>
          <div class="info-item"><span class="info-label">Model</span><span class="info-value">{model}</span></div>
          <div class="info-item"><span class="info-label">CLI Version</span><span class="info-value">{cli_version}</span></div>
          <div class="info-item"><span class="info-label">Working Dir</span><span class="info-value">{cwd}</span></div>
          <div class="info-item"><span class="info-label">Git Branch</span><span class="info-value">{git_info}</span></div>
        </div>
      </div>
      <div id="messages">{messages_html}</div>
      <div class="footer">Codex CLI session transcript · Generated {generated}</div>
    </main>
  </div>
  {analysis_btn}
  {analysis_modal}
  <script id="analysis-data" type="application/json">{analysis_json}</script>
  <script>{js}</script>
</body>
</html>"""
