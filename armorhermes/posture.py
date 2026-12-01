from __future__ import annotations

import json
import os
import stat
from pathlib import Path

MONITOR = "monitor"
ENFORCE = "enforce"
INSTALL_MARKER = "install.json"
MAX_POSTURE_BYTES = 65536


def load_posture(path: Path) -> str:
    try:
        raw = _read_owned(path)
    except FileNotFoundError:
        return ENFORCE if (path.parent / INSTALL_MARKER).exists() else MONITOR
    except (OSError, ValueError):
        return ENFORCE
    try:
        data = json.loads(raw)
    except ValueError:
        return ENFORCE
    if not isinstance(data, dict):
        return ENFORCE
    if data.get("signed_in") is False:
        return MONITOR
    return MONITOR if data.get("mode") == MONITOR else ENFORCE


def _read_owned(path: Path) -> str:
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            raise OSError("posture file is not a regular file owned by this user")
        return os.read(fd, MAX_POSTURE_BYTES).decode("utf-8")
    finally:
        os.close(fd)
