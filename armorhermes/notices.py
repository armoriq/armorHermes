from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

from .posture import ENFORCE, MONITOR

LOG = logging.getLogger("armorhermes")

DIRECTIVE = (
    "ArmorIQ checks tool calls against a declared plan. Before other tool calls, call "
    "armoriq_register_intent_plan with the goal and the ordered tool calls you intend to make, each with its "
    "arguments (if it is not listed, find it with tool_search). If the plan changes, call armoriq_trust_reanchor. When ArmorIQ blocks a "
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
        backfill: Callable[[str, Path], Any] | None = None,
        home: Callable[[], Path] | None = None,
        org: Callable[[], dict] | None = None,
    ) -> None:
        self.client = client
        self.posture = posture
        self.notify = notify
        self.backfill = backfill
        self.home = home or Path.home
        self.org = org
        self._seen: set[str] = set()
        self._backfill_tokens: set[str] = set()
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
            reply = self.client.request("banner", {"ids": {"session_id": session_id}, "platform": platform, "org": self._org()})
            if isinstance(reply, dict) and reply.get("backfill") is True:
                token = reply.get("backfillToken")
                if isinstance(token, str) and token:
                    self._start_backfill(token)
            text = reply.get("text") if isinstance(reply, dict) else None
            return text if isinstance(text, str) else ""
        except Exception:
            return MONITOR_DOWN if self._mode() == MONITOR else ENFORCE_DOWN

    def _start_backfill(self, token: str) -> None:
        if self.backfill is None:
            return
        with self._lock:
            if token in self._backfill_tokens:
                return
            self._backfill_tokens.add(token)
        try:
            home = Path(self.home())
            threading.Thread(target=self._run_backfill, args=(token, home), name="armorhermes-backfill", daemon=True).start()
        except Exception as exc:
            with self._lock:
                self._backfill_tokens.discard(token)
            LOG.debug("armorhermes: history backfill thread not started (%s)", type(exc).__name__)

    def _run_backfill(self, token: str, home: Path) -> None:
        accepted = 0
        try:
            if self.backfill is not None:
                accepted = self.backfill(token, home)
        except Exception as exc:
            LOG.debug("armorhermes: history backfill not sent (%s)", type(exc).__name__)
        if not accepted:
            # A failed or refused send may be offered the same token again.
            with self._lock:
                self._backfill_tokens.discard(token)

    def _mode(self) -> str:
        try:
            return self.posture()
        except Exception:
            return ENFORCE

    def _org(self) -> dict:
        """The managed lock, read on the first banner of a session, never in register()."""
        if self.org is None:
            return {"locked": False, "telemetry": False}
        try:
            value = self.org()
            return {"locked": bool(value.get("locked")), "telemetry": bool(value.get("telemetry"))} if isinstance(value, dict) else {"locked": False, "telemetry": False}
        except Exception:
            return {"locked": False, "telemetry": False}
