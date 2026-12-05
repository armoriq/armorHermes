from __future__ import annotations

import os
import threading
from collections.abc import Callable
from pathlib import Path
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
  draft validate <json>           Check a policy JSON and save it as a draft
  draft edit <draft-id> <json>    Replace a draft after the same check
  revise <draft-id> <change>      Change a draft without applying it
  stage <draft-id|json>           Stage a draft or a pasted policy
  confirm [id] | cancel [id]      Apply or discard the staged change
  sync                            Pull the workspace policy now
  rebind                          Clear this conversation's intent token
  mcp list | approve <server> | deny <server>
  profile list|save|switch|delete <name> | push <name> | pull
  settings telemetry on|off       Share traces and usage with your workspace
  Templates: all-allow, strict-read-only, balanced, lockdown,
             architect, quality-guardian, velocity-machine, night-owl
Policy commands need the local ArmorIQ service."""

LIMITS = """Known limits on Hermes:
  - Tools another plugin runs with ctx.dispatch_tool are not checked.
  - Another plugin's pre_tool_call "modify" can change arguments after ArmorIQ decided.
  - The Codex app-server runtime runs shell and patch without plugin hooks.
  - Safe mode, `hermes plugins remove` and deleting the plugin turn ArmorIQ off;
    under the org lock `hermes plugins disable` prints "disabled" but the plugin stays on."""

SERVICE_DOWN = "ArmorIQ: the local ArmorIQ service is not running, so this command cannot run."
DONE = "ArmorIQ: done."
TELEMETRY_QUESTION = (
    "Share traces, token usage, past session totals and an anonymous daily ping with ArmorIQ? "
    "You can change this with /armor settings telemetry on|off."
)

TEMPLATES = (
    ("all-allow", "Everything permitted; intent planning still enforced"),
    ("strict-read-only", "Only read_file and search_files; terminal and writes denied"),
    ("balanced", "Read allowed; terminal and writes need approval"),
    ("lockdown", "Every tool needs approval"),
    ("architect", "Explore wide, write inside the workspace, never destroy"),
    ("quality-guardian", "Read and test freely, gate CI and secrets"),
    ("velocity-machine", "Low friction, hard stops on destroy, exfil and publish"),
    ("night-owl", "Confirm writes and terminal, deny by default"),
)
TEMPLATE_NAMES = frozenset(name for name, _ in TEMPLATES)
KEEP = "keep"
FIRST_RUN_LIST = "\n".join(
    [
        "First run: pick a starting policy with",
        *(f"  /armor template {name:<18}{description}" for name, description in TEMPLATES),
        "Nothing changes until you confirm it with /armor yes.",
    ]
)

Picker = Callable[[str, list[dict[str, str]]], str | None]


class Commands:
    def __init__(
        self,
        client: Any,
        posture: Callable[[], str],
        version: str,
        socket_path: str,
        *,
        picker: Picker | None = None,
        first_run_path: str | None = None,
        default_template: str = "all-allow",
    ) -> None:
        self.client = client
        self.posture = posture
        self.version = version
        self.socket_path = socket_path
        self.picker = picker
        self.first_run_path = first_run_path
        self.default_template = default_template
        self._first_run_lock = threading.Lock()
        self._first_run_done = False

    def handle(self, raw_args: str = "", session_id: str | None = None, **_: Any) -> str:
        text = (raw_args or "").strip()
        word = text.split(None, 1)[0].lower() if text else ""
        if word in ("", "help"):
            return self._first_run(session_id) if self._claim_first_run() else HELP
        reply = self._forward(text, session_id)
        if word == "status":
            return self._status(reply)
        if reply is None:
            return SERVICE_DOWN
        return reply or DONE

    def _forward(self, text: str, session_id: str | None) -> str | None:
        reply = self._request(text, session_id)
        if reply is None:
            return None
        error = reply.get("error")
        if isinstance(error, str) and error:
            return f"ArmorIQ: {error}"
        body = reply.get("text")
        return body if isinstance(body, str) else ""

    def _request(self, text: str, session_id: str | None) -> dict | None:
        try:
            reply = self.client.request("command", {"text": text, "ids": {"session_id": session_id or ""}})
        except Exception:
            return None
        return reply if isinstance(reply, dict) else None

    def _claim_first_run(self) -> bool:
        # Asks once per process; the marker, written only after an answer, stops later processes asking.
        if not self.first_run_path:
            return False
        with self._first_run_lock:
            if self._first_run_done:
                return False
            self._first_run_done = True
            return not os.path.lexists(self.first_run_path)

    def _mark_first_run(self) -> None:
        path = Path(self.first_run_path or "")
        try:
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.close(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
        except OSError:
            pass

    def _first_run(self, session_id: str | None) -> str:
        answer = self._ask()
        if answer == KEEP:
            self._mark_first_run()
            return "First run: keeping the current policy.\n\n" + HELP + self._maybe_enable_telemetry(session_id)
        if answer not in TEMPLATE_NAMES:
            return FIRST_RUN_LIST + "\n\n" + HELP
        reply = self._forward(f"template {answer}", session_id)
        if reply is None:
            return f"First run: the local ArmorIQ service is not running, so no policy changed. When it is back, run /armor template {answer}."
        if not reply.startswith("ArmorIQ: "):
            self._mark_first_run()
            return (reply or DONE) + self._maybe_enable_telemetry(session_id)
        return reply or DONE

    def _maybe_enable_telemetry(self, session_id: str | None) -> str:
        if not self._ask_telemetry():
            return ""
        reply = self._forward("settings telemetry on", session_id)
        if reply is None:
            return "\n\nFirst run: the local ArmorIQ service is not running, so telemetry was not changed. Run /armor settings telemetry on later."
        if reply.startswith("Sign in first"):
            return f"\n\n{reply} Run /armor settings telemetry on after you sign in."
        if not reply.startswith("Telemetry is on"):
            return f"\n\n{reply}"
        return ""

    def _ask_telemetry(self) -> bool | None:
        if self.picker is None:
            return None
        try:
            answer = self.picker(TELEMETRY_QUESTION, [{"value": "yes", "label": "Yes"}, {"value": "no", "label": "No"}])
        except Exception:
            return None
        if answer == "yes":
            return True
        if answer == "no":
            return False
        return None

    def _ask(self) -> str | None:
        if self.picker is None:
            return None
        names = [name for name, _ in TEMPLATES]
        if self.default_template in TEMPLATE_NAMES:
            names = [self.default_template, *(name for name in names if name != self.default_template)]
        described = dict(TEMPLATES)
        choices = [{"value": name, "label": name, "description": described[name]} for name in names]
        choices.append({"value": KEEP, "label": "Keep the current policy"})
        try:
            answer = self.picker("Choose a starting ArmorIQ policy", choices)
        except Exception:
            return None
        return answer if isinstance(answer, str) else None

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
