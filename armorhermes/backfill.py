from __future__ import annotations

import logging
import math
from pathlib import Path
from typing import Any

LOG = logging.getLogger("armorhermes")
MAX_ROWS = 500
_warned = False


def _count(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value) or value < 0:
        return None
    return int(value)


def _record(row: dict) -> dict | None:
    session_id = row.get("id")
    started = row.get("started_at")
    if not isinstance(session_id, str) or not session_id:
        return None
    if not isinstance(started, (int, float)) or isinstance(started, bool) or not math.isfinite(started) or started <= 0:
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
    return {
        "id": session_id,
        "started_at": float(started),
        "model": model if isinstance(model, str) and model else "unknown",
        "input_tokens": counts[0],
        "output_tokens": counts[1],
        "cache_read_tokens": counts[2],
        "cache_write_tokens": counts[3],
        "reasoning_tokens": counts[4],
        "cost_usd": round(cost, 6),
    }


def read_history(hermes_home: Path, limit: int = 5000) -> list[dict[str, Any]]:
    """Per-session totals from Hermes' own read-only reader. A failure returns [] and is not retried."""
    global _warned
    try:
        from hermes_state import SessionDB

        db = SessionDB(Path(hermes_home) / "state.db", read_only=True)
        try:
            listed = db.list_sessions_rich(
                limit=limit, min_message_count=0, include_archived=True,
                project_compression_tips=False, include_children=False,
            )
            groups: dict[str, dict[str, Any]] = {}
            for entry in listed:
                if not isinstance(entry, dict):
                    continue
                record = _record(entry)
                if record is None:
                    continue
                # A compressed session is several rows; sum its lineage into the root id.
                root = entry.get("_lineage_root_id")
                key = root if isinstance(root, str) and root else record["id"]
                group = groups.get(key)
                if group is None:
                    groups[key] = {**record, "id": key, "_newest": record["started_at"]}
                    continue
                for field in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens"):
                    group[field] += record[field]
                group["cost_usd"] = round(group["cost_usd"] + record["cost_usd"], 6)
                group["started_at"] = min(group["started_at"], record["started_at"])
                if record["started_at"] > group["_newest"]:
                    group["_newest"] = record["started_at"]
                    group["model"] = record["model"]
            for group in groups.values():
                group.pop("_newest", None)
            return list(groups.values())
        finally:
            db.close()
    except Exception as exc:
        if not _warned:
            _warned = True
            LOG.warning("armorhermes: history backfill skipped (%s); this Hermes reader is not usable", type(exc).__name__)
        return []


def send_backfill(client: Any, hermes_home: Path, ids: dict[str, Any], token: str, limit: int = MAX_ROWS) -> int:
    """Posts the newest session totals once. Returns the number the service accepted."""
    rows = read_history(hermes_home)
    if not rows:
        return 0
    newest = sorted(rows, key=lambda r: r["started_at"], reverse=True)[:limit]
    try:
        reply = client.request("backfill", {"sessions": newest, "ids": ids, "token": token})
    except Exception as exc:
        LOG.debug("armorhermes: history backfill not sent (%s)", type(exc).__name__)
        return 0
    accepted = reply.get("accepted") if isinstance(reply, dict) else None
    return accepted if isinstance(accepted, int) and not isinstance(accepted, bool) and accepted >= 0 else 0
