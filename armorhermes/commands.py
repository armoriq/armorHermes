from __future__ import annotations

from collections.abc import Callable
from typing import Any

from .posture import ENFORCE, MONITOR

HELP = """ArmorIQ commands (/armor <command>):
  status                          Mode, sign-in, plan, token, policy and service state
  help                            This list
  yes | no                        Apply or reject the staged policy change
  list | view | export | reset    Show, export or reset the local policy
  default allow|deny|hold         Set the default decision
  add allow|deny|hold|require_approval <Tool,...>
  remove <rule-id>
  template <name>[,<name>...]     Stage one template or a strictest merge
  stage | draft | revise | confirm | cancel
  sync                            Pull the workspace policy now
  rebind                          Repair the intent token
  mcp list | approve <server> | deny <server>
  profile list|save|switch|delete <name> | push <name> | pull
  settings telemetry on|off       Share traces and usage with your workspace
Policy commands need the local ArmorIQ service."""

LIMITS = """Known limits on Hermes:
  - Tools another plugin runs with ctx.dispatch_tool are not checked.
  - Another plugin's pre_tool_call "modify" can change arguments after ArmorIQ decided.
  - The Codex app-server runtime runs shell and patch without plugin hooks.
  - Safe mode and a disabled plugin turn ArmorIQ off; use the org lock to prevent that."""

SERVICE_DOWN = "ArmorIQ: the local ArmorIQ service is not running, so this command cannot run."
DONE = "ArmorIQ: done."


class Commands:
    def __init__(self, client: Any, posture: Callable[[], str], version: str, socket_path: str) -> None:
        self.client = client
        self.posture = posture
        self.version = version
        self.socket_path = socket_path

    def handle(self, raw_args: str = "", session_id: str | None = None, **_: Any) -> str:
        text = " ".join((raw_args or "").split())
        word = text.split(" ", 1)[0].lower()
        if word in ("", "help"):
            return HELP
        reply = self._forward(text, session_id)
        if word == "status":
            return self._status(reply)
        if reply is None:
            return SERVICE_DOWN
        return reply or DONE

    def _forward(self, text: str, session_id: str | None) -> str | None:
        try:
            reply = self.client.request("command", {"text": text, "ids": {"session_id": session_id or ""}})
        except Exception:
            return None
        if not isinstance(reply, dict):
            return None
        body = reply.get("text")
        return body if isinstance(body, str) else ""

    def _status(self, daemon_report: str | None) -> str:
        lines = [f"ArmorHermes {self.version}"]
        if daemon_report is None:
            mode = self._mode()
            lines.append(f"Local service: not running ({self.socket_path}).")
            lines.append(
                "Calls that change things are blocked until it is back. Reads still run."
                if mode != MONITOR
                else "Monitor mode: nothing is blocked."
            )
        elif daemon_report:
            lines.append(daemon_report)
        lines.append(LIMITS)
        return "\n".join(lines)

    def _mode(self) -> str:
        try:
            return self.posture()
        except Exception:
            return ENFORCE
