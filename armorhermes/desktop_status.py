from __future__ import annotations

from collections.abc import Callable
from typing import Any

MODE_PREFIX = "Mode: "
BLOCKED = {"enforce": "changes are blocked", "monitor": "nothing is blocked"}


def summary(client: Any, posture: Callable[[], str], not_running: type[BaseException] | tuple = ()) -> dict:
    try:
        reply = client.request("command", {"text": "status", "ids": {"session_id": ""}})
    except Exception as exc:
        effect = BLOCKED.get(posture(), BLOCKED["enforce"])
        if isinstance(exc, not_running):
            return {"state": "down", "label": f"ArmorIQ: service not running, {effect}", "detail": "Start the ArmorHermes service to see its status."}
        return {"state": "down", "label": f"ArmorIQ: service not answering correctly, {effect}", "detail": f"The ArmorHermes service reply was refused ({exc}). Restart the service."}
    text = reply.get("text") if isinstance(reply, dict) else None
    if not isinstance(text, str):
        return {"state": "unknown", "label": "ArmorIQ: status unknown", "detail": ""}
    mode = next((line[len(MODE_PREFIX):].strip() for line in text.splitlines() if line.startswith(MODE_PREFIX)), "")
    if not mode:
        return {"state": "unknown", "label": "ArmorIQ: status unknown", "detail": text}
    return {"state": "block" if mode == "Block" else "monitor", "label": f"ArmorIQ: {mode}", "detail": text}
