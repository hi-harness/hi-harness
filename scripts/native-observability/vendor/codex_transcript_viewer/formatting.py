"""Timestamp and text formatting utilities."""

from __future__ import annotations

from datetime import datetime


def format_ts(ts_str: str) -> str:
    """Format an ISO timestamp to HH:MM:SS for inline display."""
    try:
        dt = datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
        return dt.strftime("%H:%M:%S")
    except (ValueError, TypeError):
        return ts_str[:19] if ts_str else ""


def format_ts_full(ts_str: str) -> str:
    """Format an ISO timestamp to a full human-readable UTC string."""
    try:
        dt = datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
        return dt.strftime("%Y-%m-%d %H:%M:%S UTC")
    except (ValueError, TypeError):
        return ts_str or ""


def format_duration_ms(ms: int | None) -> str:
    """Format a duration in milliseconds for display."""
    if ms is None or ms < 0:
        return "—"
    if ms < 1000:
        return f"{ms}ms"
    sec = ms / 1000
    if sec < 60:
        return f"{sec:.1f}s"
    minutes = int(sec // 60)
    secs = sec % 60
    if minutes < 60:
        return f"{minutes}m {secs:.0f}s"
    hours = minutes // 60
    mins = minutes % 60
    return f"{hours}h {mins}m"
