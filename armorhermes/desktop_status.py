from __future__ import annotations

from collections.abc import Callable
from typing import Any

MODE_PREFIX = "Mode: "
DOWN = {
    "enforce": "ArmorIQ: service not running, changes are blocked",
    "monitor": "ArmorIQ: service not running, nothing is blocked",
}


def summary(client: Any, posture: Callable[[], str]) -> dict:
    try:
        reply = client.request("command", {"text": "status", "ids": {"session_id": ""}})
    except Exception:
        mode = posture()
        return {"state": "down", "label": DOWN.get(mode, DOWN["enforce"]), "detail": "Start the ArmorHermes service to see its status."}
    text = reply.get("text") if isinstance(reply, dict) else None
    if not isinstance(text, str):
        return {"state": "unknown", "label": "ArmorIQ: status unknown", "detail": ""}
    mode = next((line[len(MODE_PREFIX):].strip() for line in text.splitlines() if line.startswith(MODE_PREFIX)), "")
    if not mode:
        return {"state": "unknown", "label": "ArmorIQ: status unknown", "detail": text}
    return {"state": "block" if mode == "Block" else "monitor", "label": f"ArmorIQ: {mode}", "detail": text}
