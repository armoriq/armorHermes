from __future__ import annotations

import hashlib
import json
import logging
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .client import DaemonNotRunning, DaemonUnavailable
from .guard import Guard
from .posture import ENFORCE, MONITOR
from .tools import capability

LOG = logging.getLogger("armorhermes")
ID_KEYS = ("session_id", "conversation_id", "task_id", "turn_id", "tool_call_id", "api_request_id")
EXEMPT = ("own", "coordination")
FAIL_OPEN_READ = "read"
CACHE_TTL_SECONDS = 10.0
CACHE_MAX_ENTRIES = 2048
PROCESS_BUFFER_CHARS = 4096
PROCESS_SESSIONS_MAX = 256
STDIN_ACTIONS = ("write", "submit")
OTHER_ACTIONS = ("list", "poll", "log", "wait", "kill", "close", "handoff")
UNKNOWN_ACTION = "ArmorIQ blocked this call: unknown process_manage action."
MIN_PREFIX_CHARS = 4
NO_CALL_ID = "ArmorIQ blocked this call: process input with no tool call id cannot be checked."
AMBIGUOUS_PROCESS = "ArmorIQ blocked this call: the process id matches more than one process with pending input; use the full id."
PROCESSES_PER_SESSION_MAX = 64

DEFAULT_DENY = "ArmorIQ blocked this call by policy."
UNAVAILABLE = (
    "ArmorIQ blocked this call: the local ArmorIQ service is not answering, so actions that change "
    "things are paused. Reads still run. Ask the user to run /armor status."
)
INTERNAL = "ArmorIQ blocked this call: the call could not be checked."
TOO_LONG_INPUT = "ArmorIQ blocked this call: the process input line is too long to check."
TOO_MANY_PROCESSES = "ArmorIQ blocked this call: too many running processes received input in this session to check it."


@dataclass(frozen=True)
class PendingInput:
    session: str
    process: str
    combined: str
    unfinished: str


@dataclass(frozen=True)
class Decision:
    allow: bool
    message: str = ""
    notice: str = ""
    cacheable: bool = True


class Gate:
    def __init__(
        self,
        guard: Callable[[], Guard],
        client: Any,
        posture: Callable[[], str],
        cwd: Callable[[], Path],
        toolset: Callable[[str], str],
        notify: Callable[[str], None],
        context: Callable[[], dict],
    ) -> None:
        self.guard = guard
        self.client = client
        self.posture = posture
        self.cwd = cwd
        self.toolset = toolset
        self.notify = notify
        self.context = context
        self.clock = time.monotonic
        self._cache: dict[str, tuple[float, Decision]] = {}
        self._buffers: OrderedDict[str, OrderedDict[str, str]] = OrderedDict()
        self._lock = threading.Lock()

    def pre_tool_call(self, tool_name: str = "", args: Any = None, **kwargs: Any) -> dict | None:
        decision = self.decide(tool_name, args, kwargs)
        return None if decision.allow else {"action": "block", "message": decision.message}

    def tool_execution(self, *, tool_name: str = "", args: Any = None, next_call: Callable, **kwargs: Any) -> Any:
        decision = self.decide(tool_name, args, kwargs)
        if not decision.allow:
            return json.dumps({"error": decision.message})
        return next_call(args)

    def decide(self, tool_name: str, args: Any, kwargs: dict) -> Decision:
        if args is not None and not isinstance(args, dict):
            return Decision(False, INTERNAL, cacheable=False)
        try:
            return self._cached_decide(tool_name, args or {}, kwargs)
        except Exception as exc:
            LOG.warning("armorhermes: decision failed for %s (%s)", tool_name, type(exc).__name__)
            return Decision(False, INTERNAL, cacheable=False)

    def _cached_decide(self, tool_name: str, args: dict, kwargs: dict) -> Decision:
        ids = {key: str(kwargs.get(key) or "") for key in ID_KEYS}
        guard = self.guard()
        cwd = self._safe_cwd(guard, ids)
        key = _cache_key(tool_name, args, ids, cwd) if ids["tool_call_id"] else None
        if key:
            with self._lock:
                cached = self._cache.pop(key, None)
                if cached and self.clock() - cached[0] < CACHE_TTL_SECONDS:
                    return cached[1]
        decision = self._decide(guard, cwd, tool_name, args, ids)
        if key and decision.cacheable:
            with self._lock:
                self._store(key, decision)
        if decision.allow and decision.notice:
            self._notify(decision.notice)
        return decision

    def _decide(self, guard: Guard, cwd: Path, tool_name: str, args: dict, ids: dict) -> Decision:
        toolset = self.toolset(tool_name) or ""
        cap = capability(tool_name, toolset)
        if cap == "own":
            return Decision(True)
        pending = self._process_input(tool_name, args, ids)
        if isinstance(pending, str):
            return Decision(False, pending)
        guarded = {**args, "data": pending.combined} if pending else args
        blocked = guard.check(tool_name, guarded, cwd)
        if blocked:
            return Decision(False, blocked)
        if cap in EXEMPT:
            decision = Decision(True)
        else:
            decision = self._daemon_decision(tool_name, toolset, cap, args, ids, pending, cwd)
        if decision.allow and pending:
            self._remember(pending)
        return decision

    def _daemon_decision(
        self, tool_name: str, toolset: str, cap: str, args: dict, ids: dict, pending: PendingInput | None, cwd: Path
    ) -> Decision:
        extra = {"cwd": str(cwd), **({"combined_input": pending.combined} if pending else {})}
        try:
            return self._ask(tool_name, toolset, cap, args, ids, extra)
        except Exception as exc:
            LOG.warning("armorhermes: daemon gave no decision for %s (%s)", tool_name, type(exc).__name__)
            return self._fallback(cap, exc)

    def _safe_cwd(self, guard: Guard, ids: dict) -> Path:
        try:
            return Path(self.cwd(ids.get("task_id") or ""))
        except Exception:
            return guard.home

    def _process_input(self, tool_name: str, args: dict, ids: dict) -> PendingInput | str | None:
        action = args.get("action")
        if tool_name != "process_manage" or action in OTHER_ACTIONS:
            return None
        if action not in STDIN_ACTIONS:
            return UNKNOWN_ACTION
        if not ids["tool_call_id"]:
            return NO_CALL_ID
        raw = args.get("data")
        data = "" if raw is None else raw if isinstance(raw, str) else str(raw)
        text = data + "\n" if action == "submit" else data
        process = _process_key(args.get("session_id"))
        with self._lock:
            session = self._buffers.pop(ids["session_id"], OrderedDict())
            self._buffers[ids["session_id"]] = session
            while len(self._buffers) > PROCESS_SESSIONS_MAX:
                self._buffers.popitem(last=False)
            aliases = [k for k in session if k == process or _aliases(k, process)]
            if len(aliases) > 1:
                return AMBIGUOUS_PROCESS
            process = aliases[0] if aliases else process
            if process not in session and len(session) >= PROCESSES_PER_SESSION_MAX:
                return TOO_MANY_PROCESSES
            combined = session.get(process, "") + text
        unfinished = combined.rsplit("\n", 1)[-1]
        if len(unfinished) > PROCESS_BUFFER_CHARS:
            return TOO_LONG_INPUT
        return PendingInput(ids["session_id"], process, combined, unfinished)

    def _remember(self, pending: PendingInput) -> None:
        with self._lock:
            session = self._buffers.get(pending.session)
            if session is None:
                return
            if pending.unfinished:
                session[pending.process] = pending.unfinished
            else:
                session.pop(pending.process, None)

    def _ask(self, tool_name: str, toolset: str, cap: str, args: dict, ids: dict, extra: dict) -> Decision:
        body = {
            "tool": tool_name,
            "toolset": toolset,
            "capability": cap,
            "args": args,
            "ids": ids,
            **extra,
            **self.context(),
        }
        reply = self.client.request("decide", body)
        verdict = reply.get("verdict")
        if verdict == "allow":
            notice = reply.get("notice")
            return Decision(True, notice=notice if isinstance(notice, str) else "")
        if verdict == "deny":
            message = reply.get("message")
            return Decision(False, message if isinstance(message, str) and message.strip() else DEFAULT_DENY)
        raise DaemonUnavailable("reply has no verdict")

    def _fallback(self, cap: str, exc: Exception) -> Decision:
        try:
            mode = self.posture()
        except Exception:
            mode = ENFORCE
        if mode == MONITOR or (cap == FAIL_OPEN_READ and isinstance(exc, DaemonNotRunning)):
            return Decision(True, cacheable=False)
        return Decision(False, UNAVAILABLE, cacheable=False)

    def _store(self, key: str, decision: Decision) -> None:
        now = self.clock()
        if len(self._cache) >= CACHE_MAX_ENTRIES:
            self._cache = {k: v for k, v in self._cache.items() if now - v[0] < CACHE_TTL_SECONDS}
            if len(self._cache) >= CACHE_MAX_ENTRIES:
                self._cache.clear()
        self._cache[key] = (now, decision)

    def _notify(self, text: str) -> None:
        try:
            self.notify(text)
        except Exception as exc:
            LOG.debug("armorhermes: notice not shown (%s)", type(exc).__name__)


def _cache_key(tool_name: str, args: dict, ids: dict, cwd: Path) -> str:
    digest = hashlib.sha256(json.dumps(args, sort_keys=True, default=str).encode("utf-8")).hexdigest()
    return "\x1f".join((ids["session_id"], ids["tool_call_id"], tool_name, digest, str(cwd)))


def _process_key(value: object) -> str:
    return str(value or "").strip().removeprefix("proc_")


def _aliases(known: str, given: str) -> bool:
    if len(known) < MIN_PREFIX_CHARS or len(given) < MIN_PREFIX_CHARS:
        return False
    return known.startswith(given) or given.startswith(known)
