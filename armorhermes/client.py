from __future__ import annotations

import hashlib
import hmac
import json
import os
import socket
import stat
import struct
import sys
import time
import uuid
from dataclasses import dataclass
from pathlib import Path

PROTOCOL_VERSION = 1
SIGNED_KINDS = frozenset({"command"})
# Signed when the key is readable: the service trusts a banner's org claim only with a valid MAC.
OPTIONALLY_SIGNED_KINDS = frozenset({"banner", "event"})
MAX_REPLY_BYTES = 1 << 20
MAX_REQUEST_BYTES = 1 << 20
DARWIN_SOL_LOCAL = 0
DARWIN_LOCAL_PEERCRED = 0x001
KEY_HEX_CHARS = 64


class DaemonUnavailable(Exception):
    pass


class DaemonNotRunning(DaemonUnavailable):
    pass


@dataclass(frozen=True)
class Client:
    socket_path: Path
    key_path: Path
    connect_timeout: float = 1.5
    reply_timeout: float = 10.0

    def request(self, kind: str, body: dict) -> dict:
        request_id = uuid.uuid4().hex
        frame = {**body, "v": PROTOCOL_VERSION, "id": request_id, "kind": kind}
        frame.pop("auth", None)
        try:
            if kind in SIGNED_KINDS:
                frame["auth"] = _request_mac(_read_key(self.key_path), request_id, kind, body)
            elif kind in OPTIONALLY_SIGNED_KINDS:
                try:
                    frame["auth"] = _request_mac(_read_key(self.key_path), request_id, kind, body)
                except (OSError, ValueError):
                    pass
            payload = (json.dumps(frame, default=str) + "\n").encode("utf-8")
            if len(payload) > MAX_REQUEST_BYTES:
                raise ValueError("request too large")
            _check_socket(Path(self.socket_path))
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
                conn.settimeout(self.connect_timeout)
                conn.connect(str(self.socket_path))
                _check_peer(conn)
                deadline = time.monotonic() + self.reply_timeout
                conn.settimeout(self.reply_timeout)
                conn.sendall(payload)
                raw = _read_line(conn, deadline)
            reply = json.loads(raw)
        except (FileNotFoundError, ConnectionRefusedError) as exc:
            raise DaemonNotRunning(str(exc) or type(exc).__name__) from exc
        except (OSError, ValueError, TypeError, RecursionError) as exc:
            raise DaemonUnavailable(str(exc) or type(exc).__name__) from exc
        return self._open(reply, request_id)

    def _open(self, reply: object, request_id: str) -> dict:
        if not isinstance(reply, dict) or reply.get("v") != PROTOCOL_VERSION or reply.get("id") != request_id:
            raise DaemonUnavailable("unexpected reply")
        text = reply.get("body")
        if not isinstance(text, str):
            raise DaemonUnavailable("reply has no body")
        try:
            key = _read_key(self.key_path)
        except OSError as exc:
            raise DaemonUnavailable(f"reply key unusable ({exc})") from exc
        mac = reply.get("mac")
        try:
            expected = hmac.new(key, f"{request_id}\n{text}".encode("utf-8", "surrogatepass"), hashlib.sha256).hexdigest()
            signed = isinstance(mac, str) and hmac.compare_digest(mac.encode("utf-8", "surrogatepass"), expected.encode())
        except (TypeError, ValueError) as exc:
            raise DaemonUnavailable("reply is not signed by the service") from exc
        if not signed:
            raise DaemonUnavailable("reply is not signed by the service")
        try:
            body = json.loads(text)
        except ValueError as exc:
            raise DaemonUnavailable("reply body is not JSON") from exc
        if not isinstance(body, dict):
            raise DaemonUnavailable("reply body is not an object")
        return body


def _request_mac(key: bytes, request_id: str, kind: str, body: dict) -> str:
    ids = body.get("ids") if isinstance(body.get("ids"), dict) else {}

    def field(value: object) -> str:
        return value if isinstance(value, str) else ""

    fields = ["request", request_id, kind, field(body.get("text")), field(ids.get("session_id")), field(ids.get("conversation_id"))]
    if kind == "banner":
        org = body.get("org") if isinstance(body.get("org"), dict) else {}
        fields += ["locked" if org.get("locked") is True else "", "telemetry" if org.get("telemetry") is True else ""]
    if kind == "event":
        data = body.get("data") if isinstance(body.get("data"), dict) else {}
        fields += [field(body.get("event")), *(field(data.get(name)) for name in ("session_id", "turn_id", "request_sha256"))]
    message = json.dumps(fields, ensure_ascii=False, separators=(",", ":"))
    return hmac.new(key, message.encode("utf-8", "surrogatepass"), hashlib.sha256).hexdigest()


def _read_key(path: Path) -> bytes:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise OSError("key must be a private file owned by this user")
        text = os.read(fd, KEY_HEX_CHARS + 2).decode("ascii", "replace").strip()
    finally:
        os.close(fd)
    if len(text) != KEY_HEX_CHARS:
        raise OSError("key has the wrong length")
    try:
        return bytes.fromhex(text)
    except ValueError as exc:
        raise OSError("key is not hex") from exc


def _check_socket(path: Path) -> None:
    info = os.lstat(path)
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
        raise OSError("socket is not owned by this user")
    parent = os.lstat(path.parent)
    if parent.st_uid != os.getuid() or parent.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        raise OSError("socket directory is writable by other users")


def _check_peer(conn: socket.socket) -> None:
    uid = _peer_uid(conn)
    if uid is not None and uid != os.getuid():
        raise OSError("daemon runs as another user")


def _peer_uid(conn: socket.socket) -> int | None:
    if hasattr(socket, "SO_PEERCRED"):
        raw = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        return struct.unpack("3i", raw)[1]
    if sys.platform == "darwin":
        raw = conn.getsockopt(DARWIN_SOL_LOCAL, DARWIN_LOCAL_PEERCRED, 76)
        return struct.unpack_from("II", raw)[1]
    return None


def _read_line(conn: socket.socket, deadline: float) -> bytes:
    data = b""
    while b"\n" not in data:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("reply deadline passed")
        conn.settimeout(remaining)
        chunk = conn.recv(65536)
        if not chunk:
            break
        data += chunk
        if len(data) > MAX_REPLY_BYTES:
            raise ValueError("reply too large")
    line = data.split(b"\n", 1)[0]
    if not line:
        raise ValueError("empty reply")
    return line
