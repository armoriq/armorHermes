from __future__ import annotations

import atexit
import hashlib
import json
import logging
import math
import os
import queue
import re
import stat
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

LOG = logging.getLogger("armorhermes")
MAX_VALUE_CHARS = 8000
REDACT_WINDOW = MAX_VALUE_CHARS * 2
CUT_MARGIN = 1024
MAX_DEPTH = 12
MAX_ITEMS = 200
DEFAULT_MAX_QUEUE = 1000
DEFAULT_MAX_SPOOL_BYTES = 5 * 1024 * 1024
IDS = ("session_id", "conversation_id", "task_id", "turn_id", "tool_call_id", "api_request_id", "platform")
FIELDS = {
    "post_tool_call": ("tool_name", "args", "result", "status", "error_type", "error_message", "duration_ms"),
    "post_api_request": (
        "model", "provider", "usage", "api_duration", "finish_reason", "started_at", "ended_at", "response_model",
        "api_call_count",
    ),
    "api_request_error": (
        "model", "provider", "api_duration", "started_at", "ended_at", "status_code", "retryable", "reason",
    ),
    "post_auxiliary_call": ("aux_task", "model", "provider", "usage", "api_duration", "api_call_count", "ended_at"),
    "pre_llm_call": ("model", "is_first_turn", "parent_session_id"),
    "post_llm_call": ("model",),
    "subagent_start": ("parent_session_id", "child_session_id", "child_subagent_id", "parent_turn_id", "child_role"),
    "subagent_stop": (
        "parent_session_id", "child_session_id", "child_subagent_id", "parent_turn_id", "child_role", "child_status",
        "duration_ms",
    ),
    "on_session_start": ("model",),
    "on_session_open": ("reason",),
    "on_session_end": ("completed", "failed", "interrupted", "turn_exit_reason", "model", "reason"),
    "on_session_finalize": ("reason",),
}  # fmt: skip
SECRET = re.compile(
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|\Z)"
    r"|sk-[A-Za-z0-9_\-]{12,}"
    r"|ak_(?:live|test|claw)_[A-Za-z0-9]{6,}"
    r"|github_pat_[A-Za-z0-9_]{20,}"
    r"|gh[pousr]_[A-Za-z0-9]{20,}"
    r"|AKIA[0-9A-Z]{16}"
    r"|xox[abprs]-[A-Za-z0-9\-]{10,}"
    r"|eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}"
    r"|(?i:bearer)\s+[A-Za-z0-9._~+/=\-]{12,}"
    r"|AIza[0-9A-Za-z_\-]{35}"
    r"|hf_[A-Za-z0-9]{20,}"
    r"|glpat-[A-Za-z0-9_\-]{20,}"
    r"|npm_[A-Za-z0-9]{20,}"
    r"|xai-[A-Za-z0-9]{20,}"
    r"|(?<![a-z0-9+.\-])[a-z0-9+.\-]+://[^\s/:@]+:[^\s/@]+@"
    r"|(?i:\"?(?:password|passwd|secret|aws_secret_access_key|api[_-]?key|token|authorization)\"?)"
    r"\s*[=:]\s*\"?(?i:bearer\s+)?[^\s\"',;]{4,}\"?",
    re.DOTALL,
)
REDACTED = "[redacted]"
SENSITIVE_KEY = re.compile(
    r"^(?:.*[_-])?(?:password|passwd|secret|token|api[_-]?key|authorization|credentials?|private[_-]?key|cookie)$",
    re.IGNORECASE,
)


class Events:
    def __init__(
        self,
        client: Any,
        spool_path: Path,
        max_spool_bytes: int = DEFAULT_MAX_SPOOL_BYTES,
        max_queue: int = DEFAULT_MAX_QUEUE,
        start_worker: bool = True,
    ) -> None:
        self.client = client
        self.spool_path = Path(spool_path)
        self.max_spool_bytes = max_spool_bytes
        self.queue: queue.Queue = queue.Queue(maxsize=max_queue)
        self.dropped = 0
        self._start_worker = start_worker
        self._worker: threading.Thread | None = None
        self._lock = threading.Lock()
        if start_worker:
            atexit.register(self.flush_to_spool)

    def hook(self, name: str) -> Callable[..., None]:
        keep = (*IDS, *FIELDS.get(name, ()))

        def callback(**kwargs: Any) -> None:
            data = {key: kwargs[key] for key in keep if key in kwargs}
            if name == "pre_llm_call" and isinstance(kwargs.get("user_message"), str):
                # The plan names the message that prompted it by this hash; the message itself stays here.
                message = kwargs["user_message"].encode("utf-8", "replace")
                data["request_sha256"] = hashlib.sha256(message).hexdigest()
            self.emit(name, data)

        callback.__name__ = f"armoriq_{name}"
        return callback

    def emit(self, event: str, data: dict) -> None:
        try:
            self.queue.put_nowait({"event": event, "data": _clean(data, 0, set()), "at": time.time()})
        except queue.Full:
            self._drop()
            return
        except Exception as exc:
            self._drop()
            LOG.debug("armorhermes: event dropped (%s)", type(exc).__name__)
            return
        self._ensure_worker()

    def process(self, item: dict) -> None:
        try:
            self.client.request("event", item)
        except Exception:
            self._spool(item)

    def flush_to_spool(self) -> None:
        while True:
            try:
                item = self.queue.get_nowait()
            except queue.Empty:
                return
            self._spool(item)
            self.queue.task_done()

    def _drop(self) -> None:
        with self._lock:
            self.dropped += 1

    def _ensure_worker(self) -> None:
        if not self._start_worker:
            return
        with self._lock:
            if self._worker is None or not self._worker.is_alive():
                self._worker = threading.Thread(target=self._run, name="armorhermes-events", daemon=True)
                self._worker.start()

    def _run(self) -> None:
        while True:
            item = self.queue.get()
            try:
                self.process(item)
            finally:
                self.queue.task_done()

    def _spool(self, item: dict) -> None:
        try:
            line = (json.dumps({"at": time.time(), **item}, default=str) + "\n").encode("utf-8")
            _private_dirs(self.spool_path.parent)
            fd = os.open(self.spool_path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "ab") as fh:
                info = os.fstat(fh.fileno())
                if info.st_uid != os.getuid() or not stat.S_ISREG(info.st_mode):
                    raise OSError("spool is not a regular file owned by this user")
                if stat.S_IMODE(info.st_mode) != 0o600:
                    os.fchmod(fh.fileno(), 0o600)
                if info.st_size + len(line) > self.max_spool_bytes:
                    self._drop()
                    return
                fh.write(line)
        except Exception as exc:
            self._drop()
            LOG.debug("armorhermes: event not spooled (%s)", type(exc).__name__)


def _private_dirs(directory: Path) -> None:
    missing = []
    current = directory
    while not current.exists():
        missing.append(current)
        current = current.parent
    for path in reversed(missing):
        path.mkdir(mode=0o700)
        os.chmod(path, 0o700)


def _clean(value: Any, depth: int, seen: set[int]) -> Any:
    if isinstance(value, str):
        if len(value) <= REDACT_WINDOW:
            text = SECRET.sub(REDACTED, value)
            return text if len(text) <= MAX_VALUE_CHARS else text[:MAX_VALUE_CHARS] + f"...<{len(value)} chars>"
        text = SECRET.sub(REDACTED, value[:REDACT_WINDOW])[:-CUT_MARGIN]
        return text[:MAX_VALUE_CHARS] + f"...<{len(value)} chars>"
    if isinstance(value, float) and not math.isfinite(value):
        return f"<{value}>"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if depth >= MAX_DEPTH or id(value) in seen:
        return "<omitted>"
    if isinstance(value, dict):
        inner = seen | {id(value)}
        return {
            str(k): REDACTED if SENSITIVE_KEY.search(str(k)) else _clean(v, depth + 1, inner)
            for k, v in list(value.items())[:MAX_ITEMS]
        }
    if isinstance(value, (list, tuple)):
        inner = seen | {id(value)}
        return [_clean(v, depth + 1, inner) for v in list(value)[:MAX_ITEMS]]
    return _clean(f"<{type(value).__name__}>", depth, seen)
