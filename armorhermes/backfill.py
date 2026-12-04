from __future__ import annotations

import logging
import math
from pathlib import Path
from typing import Any

LOG = logging.getLogger("armorhermes")
MAX_ROWS = 500
# The same bounds the service applies, so a row it would refuse is not sent.
MAX_TOKENS = 2_147_483_647
MIN_STARTED = 946_684_800.0  # 2000-01-01
MAX_STARTED = 4_102_444_800.0  # 2100-01-01
_warned = False


def _count(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value) or value < 0 or value > MAX_TOKENS:
        return None
    return math.floor(value + 0.5)


def _time(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0


def _record(row: dict) -> dict | None:
    session_id = row.get("id")
    started = row.get("started_at")
    if not isinstance(session_id, str) or not session_id:
        return None
    if not _time(started) or not MIN_STARTED <= started < MAX_STARTED:
        return None
    counts = [
        _count(row.get("input_tokens")),
        _count(row.get("output_tokens")),
        _count(row.get("cache_read_tokens")),
        _count(row.get("cache_write_tokens")),
        _count(row.get("reasoning_tokens")),
    ]
    if any(c is None for c in counts) or sum(c or 0 for c in counts) == 0:
        return None
    actual = row.get("actual_cost_usd")
    estimated = row.get("estimated_cost_usd")
    cost = 0.0
    for value in (actual, estimated):
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0:
            cost = float(value)
            break
    model = row.get("model")
    if not isinstance(model, str) or not model:
        return None
    active = [float(v) for v in (row.get("last_active"), row.get("ended_at")) if _time(v)]
    return {
        "id": session_id,
        "started_at": float(started),
        "model": model,
        "input_tokens": counts[0],
        "output_tokens": counts[1],
        "cache_read_tokens": counts[2],
        "cache_write_tokens": counts[3],
        "reasoning_tokens": counts[4],
        "cost_usd": round(cost, 6),
        "last_active": max([float(started), *active]),
    }


def read_history(hermes_home: Path, limit: int = 5000) -> list[dict[str, Any]] | None:
    """Per-session totals from Hermes' own read-only reader. A failure returns None.

    Child sessions (compression continuations, subagent runs) hold their own tokens, so they are read
    too. Hermes' ``hermes_state`` is deprecated and goes away in Hermes 0.27; there the backfill is skipped.
    """
    global _warned
    try:
        from hermes_state import SessionDB

        db = SessionDB(Path(hermes_home) / "state.db", read_only=True)
        try:
            listed = db.list_sessions_rich(
                limit=limit, min_message_count=0, include_archived=True,
                project_compression_tips=False, include_children=True,
            )
            rows: dict[str, dict[str, Any]] = {}
            for entry in listed:
                record = _record(entry) if isinstance(entry, dict) else None
                if record is not None and record["id"] not in rows:
                    rows[record["id"]] = record
            return list(rows.values())
        finally:
            db.close()
    except Exception as exc:
        if not _warned:
            _warned = True
            LOG.warning("armorhermes: history backfill skipped (%s); this Hermes reader is not usable", type(exc).__name__)
        return None


def send_backfill(client: Any, hermes_home: Path, ids: dict[str, Any], token: str, limit: int = MAX_ROWS) -> int:
    """Posts every session total, newest first, in batches of ``limit``; the last batch says ``final``.
    Stops at the first refused or failed batch. Returns the number the service accepted."""
    history = read_history(hermes_home)
    if history is None:
        return 0
    rows = sorted(history, key=lambda r: r["started_at"], reverse=True)
    if not rows:
        # An empty history still closes the run, so the service stops asking at each session start.
        try:
            client.request("backfill", {"sessions": [], "ids": ids, "token": token, "final": True})
        except Exception as exc:
            LOG.debug("armorhermes: history backfill not sent (%s)", type(exc).__name__)
        return 0
    sent = 0
    for start in range(0, len(rows), limit):
        batch = rows[start : start + limit]
        final = start + limit >= len(rows)
        try:
            reply = client.request("backfill", {"sessions": batch, "ids": ids, "token": token, "final": final})
        except Exception as exc:
            LOG.debug("armorhermes: history backfill not sent (%s)", type(exc).__name__)
            return 0
        accepted = reply.get("accepted") if isinstance(reply, dict) else None
        if not isinstance(accepted, int) or isinstance(accepted, bool) or accepted <= 0:
            return 0
        sent += accepted
    return sent
