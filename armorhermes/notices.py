from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from typing import Any

from .posture import ENFORCE, MONITOR

LOG = logging.getLogger("armorhermes")

DIRECTIVE = (
    "ArmorIQ checks tool calls against a declared plan. Before other tool calls, call "
    "armoriq_register_intent_plan with the goal and the ordered tool calls you intend to make (if it is not "
    "listed, find it with tool_search). If the plan changes, call armoriq_trust_reanchor. When ArmorIQ blocks a "
    "call, read the reason and do not try to work around it."
)
MAX_SEEN_SESSIONS = 1024
MONITOR_DOWN = "ArmorIQ is in monitor mode: nothing is blocked. Sign in with `armoriq login --product armorhermes`."
ENFORCE_DOWN = (
    "ArmorIQ: the local ArmorIQ service is not running. Calls that change things are blocked until it is back. "
    "Reads still run. Run /armor status."
)


class Banner:
    def __init__(
        self,
        client: Any,
        posture: Callable[[], str],
        notify: Callable[[str], None],
        backfill: Callable[[], Any] | None = None,
    ) -> None:
        self.client = client
        self.posture = posture
        self.notify = notify
        self.backfill = backfill
        self._seen: set[str] = set()
        self._backfill_started = False
        self._lock = threading.Lock()

    def on_session(self, session_id: str | None = None, platform: str | None = None, **_: Any) -> None:
        key = session_id or ""
        with self._lock:
            if key in self._seen:
                return
            if len(self._seen) >= MAX_SEEN_SESSIONS:
                self._seen.clear()
            self._seen.add(key)
        text = self._text(key, platform or "")
        if not text:
            return
        try:
            self.notify(text)
        except Exception as exc:
            LOG.debug("armorhermes: banner not shown (%s)", type(exc).__name__)

    def _text(self, session_id: str, platform: str) -> str:
        try:
            reply = self.client.request("banner", {"ids": {"session_id": session_id}, "platform": platform})
            if isinstance(reply, dict) and reply.get("backfill") is True:
                self._start_backfill()
            text = reply.get("text") if isinstance(reply, dict) else None
            return text if isinstance(text, str) else ""
        except Exception:
            return MONITOR_DOWN if self._mode() == MONITOR else ENFORCE_DOWN

    def _start_backfill(self) -> None:
        if self.backfill is None:
            return
        with self._lock:
            if self._backfill_started:
                return
            self._backfill_started = True
        threading.Thread(target=self._run_backfill, name="armorhermes-backfill", daemon=True).start()

    def _run_backfill(self) -> None:
        try:
            self.backfill()
        except Exception as exc:
            LOG.debug("armorhermes: history backfill not sent (%s)", type(exc).__name__)

    def _mode(self) -> str:
        try:
            return self.posture()
        except Exception:
            return ENFORCE
